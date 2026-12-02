// soc/wifi.tsx — WIFI CAPTURE, bettercap engine (KK 2026-12-02).
//
// The flow KK described, driven end-to-end by bettercap's api.rest on bridge-01:
//   DEVICE → CARD → NETWORK → TECHNIQUE (pmkid/deauth/passive) → WAIT for the
//   4-way handshake → GPU PIPELINE (convert → vast.ai hashcat → verdicts).
//
// The app talks to the bridge, the bridge proxies bettercap (creds stay
// server-side — never in the app bundle) and enforces the standing gate:
// deauth/assoc on a third-party AP needs an APPROVED engagement whose scope
// NAMES the bssid (lab radios 02:00:00:00:00:* are exempt). Approval comes
// from the SOW flow (KK 2026-12-02, dir_1796235078463): NO typing — the app
// generates the SOW itself from the flow answers (selected AP + technique);
// the app/bridge creates + autofills the engagement, you download the
// signable doc, upload the signed copy — the upload unlocks RUN.
//
// Data: GET /soc/wifi/bettercap/{session,events} · POST /soc/wifi/bettercap/cmd
//       GET /soc/wifi/pipeline · POST /soc/wifi/pipeline/{run,timer}
//       SOW: GET /soc/wifi/sow?bssid= · POST /soc/wifi/sow
//            GET /soc/wifi/sow/:id/download · POST /soc/wifi/sow/:id/upload
//
// Visual language: the SOC board's ventures-style cards (gray[800], hairline
// border, left accent rail) + mono chips + uppercase micro labels.

import { useState, useCallback, useEffect, useRef } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import * as DocumentPicker from "expo-document-picker";
import { getBridgeUrl, getAuthHeaders } from "../../lib/bridge-api";
import { colors, withAlpha } from "../../lib/design-tokens";
import { safe } from "../../components/soc/safe";

const ACCENT = colors.accent;
const HAIRLINE = "rgba(255,255,255,0.04)";
const MONO = "monospace";

// ── Types (mirror routes/wifi.js bettercap + pipeline endpoints) ──

interface Ap {
  bssid: string;
  ssid: string | null;
  vendor: string;
  channel: number | null;
  frequency: number | null;
  rssi: number;
  encryption: string;
  cipher: string | null;
  authentication: string | null;
  clients: { mac: string; vendor: string }[];
  handshake: boolean;
  hs: "full" | "half" | "pmkid" | null;
  first_seen: string | null;
  last_seen: string | null;
}

interface SessionResp {
  host: string;
  engine: string;
  version: string | null;
  started_at: string | null;
  iface: { name: string | null; mac: string | null; vendor: string | null };
  packets: { sent: number; received: number } | null;
  count: number;
  aps: Ap[];
}

interface BEvent {
  tag: string;
  time: string;
  file: string | null;
  ap: string | null;
  station: string | null;
  full: boolean;
  half: boolean;
  pmkid: string | null;
  new_packets: number;
}

interface PipelineState {
  pcaps: { file: string; ssid: string; size: number; mtime: number }[];
  hashes: { file: string; ssid: string; size: number; mtime: number }[];
  verdicts: { file: string; ssid: string; verdict: string }[];
  timer_enabled: boolean;
  timer_active: boolean;
  instance: string;
  log_tail: string[];
}

const TECHNIQUES = [
  { key: "passive", label: "PASSIVE" },
  { key: "pmkid", label: "PMKID" },
  { key: "deauth", label: "DEAUTH" },
] as const;
type Technique = typeof TECHNIQUES[number]["key"];

interface SowState {
  engagement_id: string;
  status: string;
  signed: boolean;
  download_url: string;
}

const LAB_MAC_RE = /^02:00:00:00:00:/i;

function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!t) return "—";
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function rssiColor(rssi: number): string {
  if (rssi >= -60) return colors.success;
  if (rssi >= -75) return ACCENT;
  return colors.gray[400];
}

// ── Screen ──

export default function WifiCaptureScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [session, setSession] = useState<SessionResp | null>(null);
  const [events, setEvents] = useState<BEvent[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [pipeline, setPipeline] = useState<PipelineState | null>(null);
  const [pipeError, setPipeError] = useState<string | null>(null);

  const [selected, setSelected] = useState<string | null>(null);
  const [technique, setTechnique] = useState<Technique>("passive");

  // SOW flow state (KK 2026-12-02, dir_1796235078463) — the app generates the
  // SOW from the flow answers; the client never types it.
  const [sowState, setSowState] = useState<SowState | null>(null);
  const [sowBusy, setSowBusy] = useState<string | null>(null); // "gen" | "dl" | "up"
  const [sowError, setSowError] = useState<string | null>(null);

  const [cmdRunning, setCmdRunning] = useState(false);
  const [cmdOut, setCmdOut] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // pipeline action spinner

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // ── live poll: session + events (3s) ──
  useEffect(() => {
    let dead = false;
    const tick = async () => {
      try {
        const [sr, er] = await Promise.all([
          fetch(`${getBridgeUrl()}/soc/wifi/bettercap/session`, { headers: getAuthHeaders() }),
          fetch(`${getBridgeUrl()}/soc/wifi/bettercap/events?n=40`, { headers: getAuthHeaders() }),
        ]);
        if (dead) return;
        if (sr.ok) {
          const d: SessionResp = await sr.json();
          setSession(d);
          setLoadError(null);
        } else {
          setLoadError(`bridge answered ${sr.status} — is the bettercap route deployed? (needs bridge restart)`);
        }
        if (er.ok) {
          const evs: BEvent[] = await er.json();
          setEvents(evs);
        }
      } catch (e: any) {
        if (!dead && e?.name !== "AbortError") setLoadError("bridge unreachable — check WG / the bridge container");
      }
    };
    tick();
    const iv = setInterval(tick, 3000);
    return () => { dead = true; clearInterval(iv); };
  }, []);

  // ── live poll: pipeline (5s) ──
  useEffect(() => {
    let dead = false;
    const tick = async () => {
      try {
        const r = await fetch(`${getBridgeUrl()}/soc/wifi/pipeline`, { headers: getAuthHeaders() });
        if (dead) return;
        if (r.ok) {
          setPipeline(await r.json());
          setPipeError(null);
        } else {
          setPipeError(`pipeline answered ${r.status}`);
        }
      } catch (e: any) {
        if (!dead && e?.name !== "AbortError") setPipeError("pipeline unreachable");
      }
    };
    tick();
    const iv = setInterval(tick, 5000);
    return () => { dead = true; clearInterval(iv); };
  }, []);

  // ── SOW state restore when a network is selected (best-effort) ──
  useEffect(() => {
    if (!selected) return;
    let dead = false;
    (async () => {
      try {
        const r = await fetch(`${getBridgeUrl()}/soc/wifi/sow?bssid=${encodeURIComponent(selected)}`, { headers: getAuthHeaders() });
        if (dead) return;
        const d = await r.json().catch(() => ({}));
        if (r.ok && d.engagement_id) {
          setSowState({
            engagement_id: String(d.engagement_id),
            status: String(d.status || "scoping"),
            signed: Boolean(d.signed),
            download_url: String(d.download_url),
          });
          setSowError(null);
        } else if (r.ok) {
          setSowState(null);
        }
      } catch (e: any) {
        // silent — restore is best-effort, generation retries anyway
      }
    })();
    return () => { dead = true; };
  }, [selected]);

  const selAp = session?.aps.find((a) => a.bssid === selected) || null;
  const isLabTarget = selAp ? LAB_MAC_RE.test(selAp.bssid) : false;

  // handshake state for the selected AP (event feed is oldest→newest)
  const hsEvents = events.filter((e) => e.tag === "wifi.client.handshake");
  const selHs = [...hsEvents].reverse().find((e) => e.ap === selected) || null;
  // NOTE: bettercap's raw AP "handshake" flag is unreliable — it flips on wifi.assoc
  // even when the capture holds nothing crackable (GEKKOP case: flag true, pcap = 2 frames,
  // hcxpcapngtool wrote no hash). Only real handshake EVENTS count.
  const captured = Boolean(selAp?.hs) || Boolean(selHs);
  // per-AP aggregated quality from the bridge first (full > pmkid > half),
  // event feed as fallback for the selected AP
  const hsQuality = selAp?.hs === "full" ? "FULL"
    : selAp?.hs === "pmkid" ? "PMKID"
    : selAp?.hs === "half" ? "HALF"
    : selHs
      ? selHs.full ? "FULL" : selHs.pmkid ? "PMKID" : "HALF"
      : null;
  const hsFile = selHs?.file || (selAp ? `${selAp.ssid || "net"}_${selAp.bssid}.pcap` : null);

  const recentCaps = [...hsEvents].reverse().filter((e) => e.file).slice(0, 4);

  const runTechnique = useCallback(async () => {
    if (!selAp) return;
    setCmdRunning(true);
    setCmdOut(null);
    setRunError(null);
    const needGate = technique !== "passive" && !isLabTarget;
    const cmd =
      technique === "pmkid" ? `wifi.assoc ${selAp.bssid}`
        : technique === "deauth" ? `wifi.deauth ${selAp.bssid}`
          : "wifi.recon on";
    try {
      const res = await fetch(`${getBridgeUrl()}/soc/wifi/bettercap/cmd`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ cmd, engagement_id: needGate ? sowState?.engagement_id || "" : undefined }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRunError(`${res.status} · ${safe(body.error, "command failed")}`);
        return;
      }
      setCmdOut(String(body.msg || "ok").trim());
    } catch (e: any) {
      setRunError(`network error: ${safe(e?.message, String(e))}`);
    } finally {
      setCmdRunning(false);
    }
  }, [selAp, technique, isLabTarget, sowState]);

  // ── SOW flow: generate → download → upload signed (KK 2026-12-02) ──
  const generateSow = useCallback(async () => {
    if (!selAp) return;
    setSowBusy("gen");
    setSowError(null);
    try {
      const res = await fetch(`${getBridgeUrl()}/soc/wifi/sow`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ bssid: selAp.bssid, ssid: selAp.ssid || "", technique }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSowError(`${res.status} · ${safe(d.error, "generation failed")}`);
        return;
      }
      setSowState({
        engagement_id: String(d.engagement_id),
        status: String(d.status || "scoping"),
        signed: Boolean(d.signed),
        download_url: String(d.download_url),
      });
    } catch (e: any) {
      setSowError(`network error: ${safe(e?.message, String(e))}`);
    } finally {
      setSowBusy(null);
    }
  }, [selAp, technique]);

  const downloadSow = useCallback(async () => {
    if (!sowState) return;
    setSowBusy("dl");
    setSowError(null);
    try {
      const uri = `${getBridgeUrl()}${sowState.download_url}`;
      const dest = `${FileSystem.cacheDirectory}SOW-${sowState.engagement_id}.pdf`;
      const dl = await FileSystem.downloadAsync(uri, dest, { headers: getAuthHeaders() });
      if (dl.status !== 200) {
        setSowError(`download ${dl.status} — retry GENERATE first`);
        return;
      }
      await Sharing.shareAsync(dl.uri, { mimeType: "application/pdf", dialogTitle: "SOW — firmar y subir la copia" });
    } catch (e: any) {
      setSowError(`share failed: ${safe(e?.message, String(e))}`);
    } finally {
      setSowBusy(null);
    }
  }, [sowState]);

  const uploadSignedSow = useCallback(async () => {
    if (!sowState) return;
    setSowBusy("up");
    setSowError(null);
    try {
      const pick = await DocumentPicker.getDocumentAsync({ type: ["application/pdf", "image/*"], copyToCacheDirectory: true });
      const asset = (pick as any).assets?.[0];
      if ((pick as any).canceled || !asset) return;
      const b64 = await FileSystem.readAsStringAsync(asset.uri, { encoding: FileSystem.EncodingType.Base64 });
      const res = await fetch(`${getBridgeUrl()}${sowState.download_url.replace(/\/download$/, "/upload")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({ data: b64, filename: asset.name || "signed.jpg" }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSowError(`${res.status} · ${safe(d.error, "upload failed")}`);
        return;
      }
      setSowState({ ...sowState, signed: true, status: "approved" });
    } catch (e: any) {
      setSowError(`upload failed: ${safe(e?.message, String(e))}`);
    } finally {
      setSowBusy(null);
    }
  }, [sowState]);

  const pipelineAction = useCallback(async (path: string, body?: object) => {
    setBusy(path);
    try {
      const res = await fetch(`${getBridgeUrl()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: body ? JSON.stringify(body) : undefined,
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) setPipeError(`${res.status} · ${safe(d.error, "failed")}`);
    } catch (e: any) {
      setPipeError(`network error: ${safe(e?.message, String(e))}`);
    } finally {
      setBusy(null);
    }
  }, []);

  const timerOn = pipeline?.timer_enabled === true || pipeline?.timer_active === true;

  // deauth/assoc on a third-party AP: the RUN button stays locked until the
  // signed SOW is uploaded (the bridge enforces the same gate server-side).
  const needSow = technique !== "passive" && !isLabTarget;
  const canRun = !needSow || Boolean(sowState?.signed);

  return (
    <View style={{ flex: 1, backgroundColor: colors.gray[850], paddingTop: insets.top }}>
      <BackRow onBack={() => router.back()} />

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
        showsVerticalScrollIndicator={false}
      >
        {/* Header */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 4 }}>
          <Text style={{ fontSize: 26 }}>📡</Text>
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.gray[50], fontSize: 16, fontWeight: "700" }}>WIFI CAPTURE</Text>
            <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, letterSpacing: 1, marginTop: 2 }}>
              BETTERCAP ENGINE · BRIDGE-01 → GPU PIPELINE
            </Text>
          </View>
          {session ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.success }} />
              <Text style={{ color: colors.success, fontFamily: MONO, fontSize: 9, fontWeight: "bold", letterSpacing: 1 }}>LIVE</Text>
            </View>
          ) : null}
        </View>

        {/* ── DEVICE ── */}
        <MicroLabel label="DEVICE" />
        <View
          style={{
            backgroundColor: colors.gray[800],
            borderRadius: 10,
            borderWidth: 1,
            borderColor: HAIRLINE,
            borderLeftWidth: 3,
            borderLeftColor: session ? colors.success : colors.gray[600],
            padding: 14,
            marginBottom: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <Text style={{ fontSize: 20 }}>🖥️</Text>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.gray[50], fontSize: 15, fontWeight: "600" }}>
                bridge-01 · bettercap{session?.version ? ` v${safe(session.version)}` : ""}
              </Text>
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginTop: 2 }}>
                session {timeAgo(session?.started_at || null)} · {(session?.packets?.sent ?? 0).toLocaleString()} pkts sent · {session?.count ?? 0} networks
              </Text>
            </View>
          </View>
        </View>

        {/* ── CARD ── */}
        <MicroLabel label="WIFI CARD" />
        <View
          style={{
            backgroundColor: colors.gray[800],
            borderRadius: 10,
            borderWidth: 1,
            borderColor: HAIRLINE,
            borderLeftWidth: 3,
            borderLeftColor: ACCENT,
            padding: 14,
            marginBottom: 8,
          }}
        >
          {session?.iface?.name ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Text style={{ fontSize: 20 }}>📶</Text>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ color: colors.gray[50], fontFamily: MONO, fontSize: 13, fontWeight: "700" }} numberOfLines={1}>
                    {safe(session.iface.name)}
                  </Text>
                  <Chip label="ENGINE CARD" color={ACCENT} />
                </View>
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginTop: 3 }}>
                  {safe(session.iface.mac)} · {safe(session.iface.vendor || "RTL8812AU")} · monitor + deauth
                </Text>
              </View>
            </View>
          ) : (
            <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 11 }}>waiting for session…</Text>
          )}
        </View>

        {/* ── NETWORKS ── */}
        <MicroLabel label={session ? `NETWORKS · ${session.count}` : "NETWORKS"} />
        <View
          style={{
            backgroundColor: colors.gray[800],
            borderRadius: 10,
            borderWidth: 1,
            borderColor: HAIRLINE,
            marginBottom: 8,
          }}
        >
          {loadError ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: colors.error, fontFamily: MONO, fontSize: 11, lineHeight: 16 }}>{loadError}</Text>
            </View>
          ) : !session ? (
            <View style={{ padding: 14, flexDirection: "row", alignItems: "center", gap: 10 }}>
              <ActivityIndicator size="small" color={ACCENT} />
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 11 }}>CONNECTING TO BETTERCAP…</Text>
            </View>
          ) : session.aps.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 11 }}>no networks yet — recon listening…</Text>
            </View>
          ) : (
            session.aps.map((a, idx) => {
              const isSel = selected === a.bssid;
              return (
                <Pressable
                  key={a.bssid}
                  onPress={() => { setSelected(a.bssid); setCmdOut(null); setRunError(null); }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    padding: 13,
                    borderBottomWidth: idx < session.aps.length - 1 ? 1 : 0,
                    borderBottomColor: HAIRLINE,
                    backgroundColor: isSel ? ACCENT + "10" : "transparent",
                    borderLeftWidth: isSel ? 3 : 0,
                    borderLeftColor: ACCENT,
                    opacity: pressed ? 0.8 : 1,
                  })}
                >
                  <View style={{ flex: 1, paddingRight: 10 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Text
                        style={{ color: isSel ? colors.gray[50] : colors.gray[100], fontSize: 14, fontWeight: isSel ? "700" : "600" }}
                        numberOfLines={1}
                      >
                        {safe(a.ssid || "<hidden>")}
                      </Text>
                      <Chip label={safe(a.encryption)} color={a.encryption === "OPEN" ? colors.warning : colors.gray[300]} />
                      {a.hs === "full" ? <Chip label="✓ HS FULL" color={colors.success} />
                        : a.hs === "pmkid" ? <Chip label="◇ PMKID" color={colors.success} />
                        : a.hs === "half" ? <Chip label="~ HS HALF" color={colors.warning} /> : null}
                    </View>
                    <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginTop: 3 }} numberOfLines={1}>
                      {safe(a.bssid)} · ch {a.channel ?? "?"} · {a.clients.length} client{a.clients.length === 1 ? "" : "s"}
                      {a.authentication ? ` · ${safe(a.authentication)}` : ""}
                    </Text>
                  </View>
                  <View style={{ alignItems: "flex-end", gap: 3 }}>
                    <Text style={{ color: rssiColor(a.rssi), fontFamily: MONO, fontSize: 11, fontWeight: "bold" }}>{a.rssi}</Text>
                    <Text style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 8, letterSpacing: 1 }}>DBM</Text>
                  </View>
                </Pressable>
              );
            })
          )}
        </View>

        {/* ── TECHNIQUE ── */}
        {selAp ? (
          <>
            <MicroLabel label="TECHNIQUE" />
            <View
              style={{
                backgroundColor: colors.gray[800],
                borderRadius: 10,
                borderWidth: 1,
                borderColor: HAIRLINE,
                borderLeftWidth: 3,
                borderLeftColor: isLabTarget ? colors.status.in_progress : ACCENT,
                padding: 14,
                marginBottom: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <Text style={{ color: colors.gray[50], fontFamily: MONO, fontSize: 13, fontWeight: "700" }} numberOfLines={1}>
                  {safe(selAp.ssid || "<hidden>")}
                </Text>
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10 }} numberOfLines={1}>
                  {safe(selAp.bssid)}
                </Text>
              </View>

              <View style={{ flexDirection: "row", gap: 6, marginBottom: 12 }}>
                {TECHNIQUES.map((t) => (
                  <Pressable
                    key={t.key}
                    onPress={() => { setTechnique(t.key); setCmdOut(null); setRunError(null); }}
                    style={({ pressed }) => ({
                      paddingHorizontal: 14,
                      paddingVertical: 7,
                      borderRadius: 6,
                      backgroundColor: technique === t.key ? ACCENT + "22" : "transparent",
                      borderWidth: 1,
                      borderColor: technique === t.key ? ACCENT + "44" : "transparent",
                      opacity: pressed ? 0.7 : 1,
                    })}
                  >
                    <Text
                      style={{
                        color: technique === t.key ? ACCENT : colors.gray[400],
                        fontFamily: MONO,
                        fontSize: 10,
                        fontWeight: "bold",
                        letterSpacing: 1,
                      }}
                    >
                      {t.label}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginBottom: 12 }}>
                {technique === "pmkid"
                  ? "wifi.assoc — PMKID grab from the AP (no client needed)"
                  : technique === "deauth"
                    ? "wifi.deauth — kick all clients, capture the re-join 4-way"
                    : "listen only — wait for a natural handshake (recon is on)"}
              </Text>

              {technique !== "passive" && !isLabTarget ? (
                <View style={{ marginTop: 2 }}>
                  <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, letterSpacing: 1, marginBottom: 5 }}>
                    AUTHORIZATION — SOW (CLIENT STATEMENT OF WORK)
                  </Text>
                  <Text style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 10, lineHeight: 15 }}>
                    The app generates the SOW from this selection — {selAp.ssid || "network"} · {selAp.bssid} · {technique}. Nothing to type.
                  </Text>
                  <Pressable
                    onPress={generateSow}
                    disabled={sowBusy !== null}
                    style={({ pressed }) => ({
                      marginTop: 8,
                      alignItems: "center",
                      paddingVertical: 10,
                      borderRadius: 8,
                      backgroundColor: ACCENT + "18",
                      borderWidth: 1,
                      borderColor: ACCENT + "44",
                      opacity: pressed || sowBusy !== null ? 0.6 : 1,
                    })}
                  >
                    <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 11, fontWeight: "bold", letterSpacing: 2 }}>
                      {sowBusy === "gen" ? "GENERATING…" : "⚙ GENERATE SOW"}
                    </Text>
                  </Pressable>

                  {sowState ? (
                    <View style={{ marginTop: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                        <Chip label={sowState.signed ? "✓ SIGNED" : "PENDING SIGNATURE"} color={sowState.signed ? colors.success : colors.warning} />
                        <Chip label={safe(sowState.engagement_id)} color={colors.gray[300]} />
                      </View>
                      {!sowState.signed ? (
                        <View style={{ flexDirection: "row", gap: 8 }}>
                          <Pressable
                            onPress={downloadSow}
                            disabled={sowBusy !== null}
                            style={({ pressed }) => ({
                              flex: 1,
                              alignItems: "center",
                              paddingVertical: 10,
                              borderRadius: 8,
                              backgroundColor: colors.gray[850],
                              borderWidth: 1,
                              borderColor: colors.gray[600],
                              opacity: pressed || sowBusy !== null ? 0.6 : 1,
                            })}
                          >
                            <Text style={{ color: colors.gray[100], fontFamily: MONO, fontSize: 10, fontWeight: "bold", letterSpacing: 1 }}>
                              {sowBusy === "dl" ? "…" : "⬇ DOWNLOAD SOW"}
                            </Text>
                          </Pressable>
                          <Pressable
                            onPress={uploadSignedSow}
                            disabled={sowBusy !== null}
                            style={({ pressed }) => ({
                              flex: 1,
                              alignItems: "center",
                              paddingVertical: 10,
                              borderRadius: 8,
                              backgroundColor: colors.success + "18",
                              borderWidth: 1,
                              borderColor: colors.success + "44",
                              opacity: pressed || sowBusy !== null ? 0.6 : 1,
                            })}
                          >
                            <Text style={{ color: colors.success, fontFamily: MONO, fontSize: 10, fontWeight: "bold", letterSpacing: 1 }}>
                              {sowBusy === "up" ? "UPLOADING…" : "⬆ UPLOAD SIGNED"}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                      <Text style={{ color: sowState.signed ? colors.success : colors.gray[500], fontFamily: MONO, fontSize: 9, marginTop: 8, lineHeight: 13 }}>
                        {sowState.signed
                          ? "SIGNED — the server gate is open for this bssid."
                          : "The app autofilled the engagement (bssid/ssid above). Download the SOW, sign it, upload the signed copy — upload unlocks RUN."}
                      </Text>
                    </View>
                  ) : null}
                  {sowError ? (
                    <Text style={{ color: colors.error, fontFamily: MONO, fontSize: 9, marginTop: 8, lineHeight: 13 }}>{sowError}</Text>
                  ) : null}
                </View>
              ) : null}
              {isLabTarget ? (
                <Text style={{ color: colors.status.in_progress, fontFamily: MONO, fontSize: 9, marginBottom: 8 }}>
                  LAB RADIO (02:00:00:00:00:*) — OUR NETWORK, NO ENGAGEMENT NEEDED
                </Text>
              ) : null}

              <Pressable
                onPress={runTechnique}
                disabled={cmdRunning || !canRun}
                style={({ pressed }) => ({
                  marginTop: 12,
                  alignItems: "center",
                  paddingVertical: 12,
                  borderRadius: 8,
                  backgroundColor: ACCENT + "18",
                  borderWidth: 1,
                  borderColor: ACCENT + "44",
                  opacity: pressed || cmdRunning || !canRun ? 0.5 : 1,
                })}
              >
                {cmdRunning ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <ActivityIndicator size="small" color={ACCENT} />
                    <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 12, fontWeight: "bold", letterSpacing: 2 }}>
                      RUNNING {technique.toUpperCase()}…
                    </Text>
                  </View>
                ) : !canRun ? (
                  <Text style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 12, fontWeight: "bold", letterSpacing: 2 }}>
                    🔒 SIGNED SOW REQUIRED
                  </Text>
                ) : (
                  <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 12, fontWeight: "bold", letterSpacing: 2 }}>
                    ▶ RUN {technique.toUpperCase()}
                  </Text>
                )}
              </Pressable>

              {cmdOut ? (
                <View style={{ backgroundColor: colors.gray[850], borderRadius: 6, padding: 10, marginTop: 10 }}>
                  <Text style={{ color: colors.gray[300], fontFamily: MONO, fontSize: 9, lineHeight: 13 }} numberOfLines={6}>
                    {cmdOut}
                  </Text>
                </View>
              ) : null}
            </View>
          </>
        ) : null}

        {/* ── ERROR ── */}
        {runError ? (
          <View
            style={{
              backgroundColor: withAlpha(colors.error, 0.08),
              borderRadius: 10,
              borderWidth: 1,
              borderColor: withAlpha(colors.error, 0.35),
              borderLeftWidth: 3,
              borderLeftColor: colors.error,
              padding: 14,
              marginBottom: 8,
            }}
          >
            <Text style={{ color: colors.error, fontFamily: MONO, fontSize: 10, fontWeight: "bold", letterSpacing: 1, marginBottom: 4 }}>
              COMMAND REFUSED / FAILED
            </Text>
            <Text style={{ color: colors.gray[200], fontFamily: MONO, fontSize: 11, lineHeight: 16 }}>{runError}</Text>
          </View>
        ) : null}

        {/* ── HANDSHAKE WAIT ── */}
        {selAp ? (
          <>
            <MicroLabel label="HANDSHAKE" />
            <View
              style={{
                backgroundColor: colors.gray[800],
                borderRadius: 10,
                borderWidth: 1,
                borderColor: HAIRLINE,
                borderLeftWidth: 3,
                borderLeftColor: captured ? colors.success : colors.gray[600],
                padding: 14,
                marginBottom: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <Text
                  style={{
                    color: captured ? colors.success : colors.gray[400],
                    fontFamily: MONO,
                    fontSize: 15,
                    fontWeight: "bold",
                    letterSpacing: 1,
                  }}
                >
                  {captured ? "◉ HANDSHAKE CAPTURED" : "○ WAITING FOR HANDSHAKE…"}
                </Text>
                {hsQuality ? <Chip label={hsQuality} color={captured && hsQuality !== "HALF" ? colors.success : colors.warning} /> : null}
              </View>
              {captured && hsFile ? (
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginBottom: 4 }} numberOfLines={1}>
                  {safe(hsFile)}
                </Text>
              ) : null}
              {hsQuality === "HALF" ? (
                <Text style={{ color: colors.warning, fontFamily: MONO, fontSize: 9, lineHeight: 13 }}>
                  HALF = partial 4-way only — keep waiting (or deauth) for a FULL handshake; PMKID is instantly crackable.
                </Text>
              ) : captured ? (
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, lineHeight: 13 }}>
                  feeds the GPU pipeline below — pcap → 22000 → hashcat → verdict.
                </Text>
              ) : (
                <Text style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 9, lineHeight: 13 }}>
                  this updates live from the bettercap event feed — a client must (re)connect for the 4-way.
                </Text>
              )}
            </View>

            {recentCaps.length > 0 ? (
              <>
                <MicroLabel label="RECENT CAPTURES" />
                <View
                  style={{
                    backgroundColor: colors.gray[800],
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: HAIRLINE,
                    marginBottom: 8,
                  }}
                >
                  {recentCaps.map((e, i) => (
                    <View
                      key={`${e.file}-${i}`}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        padding: 12,
                        borderBottomWidth: i < recentCaps.length - 1 ? 1 : 0,
                        borderBottomColor: HAIRLINE,
                      }}
                    >
                      <View style={{ flex: 1, paddingRight: 10 }}>
                        <Text style={{ color: colors.gray[200], fontFamily: MONO, fontSize: 10 }} numberOfLines={1}>
                          {safe(e.file || e.ap || "?")}
                        </Text>
                        <Text style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 9, marginTop: 2 }}>
                          {safe(e.ap)} · {timeAgo(e.time)}
                        </Text>
                      </View>
                      <Chip label={e.full ? "FULL" : e.pmkid ? "PMKID" : "HALF"} color={e.full || e.pmkid ? colors.success : colors.warning} />
                    </View>
                  ))}
                </View>
              </>
            ) : null}
          </>
        ) : null}

        {/* ── GPU PIPELINE ── */}
        <MicroLabel label="GPU PIPELINE" />
        <View
          style={{
            backgroundColor: colors.gray[800],
            borderRadius: 10,
            borderWidth: 1,
            borderColor: HAIRLINE,
            borderLeftWidth: 3,
            borderLeftColor: timerOn ? colors.success : colors.gray[600],
            padding: 14,
            marginBottom: 8,
          }}
        >
          <View style={{ flexDirection: "row", gap: 10, marginBottom: 12 }}>
            <StatCell label="PCAPS" value={String(pipeline?.pcaps.length ?? "…")} color={colors.gray[50]} />
            <StatCell label="QUEUED" value={String(pipeline?.hashes.length ?? "…")} color={colors.gray[300]} />
            <StatCell label="VERDICTS" value={String(pipeline?.verdicts.length ?? "…")} color={ACCENT} />
          </View>

          {/* AUTO toggle — the 5-min timer (convert + GPU dispatch, no app needed) */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
              <Text style={{ color: colors.gray[200], fontFamily: MONO, fontSize: 10, fontWeight: "bold", letterSpacing: 1 }}>
                AUTO CRACK
              </Text>
              <Chip label={timerOn ? "ON · 5MIN" : "OFF"} color={timerOn ? colors.success : colors.gray[500]} />
              {pipeline?.instance ? <Chip label={`GPU #${safe(pipeline.instance)}`} color={ACCENT} /> : null}
            </View>
            <Pressable
              onPress={() => pipelineAction("/soc/wifi/pipeline/timer", { enabled: !timerOn })}
              disabled={busy !== null}
              style={({ pressed }) => ({
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 6,
                backgroundColor: timerOn ? colors.error + "22" : colors.success + "22",
                borderWidth: 1,
                borderColor: timerOn ? colors.error + "44" : colors.success + "44",
                opacity: pressed || busy !== null ? 0.6 : 1,
              })}
            >
              <Text
                style={{
                  color: timerOn ? colors.error : colors.success,
                  fontFamily: MONO,
                  fontSize: 10,
                  fontWeight: "bold",
                  letterSpacing: 1,
                }}
              >
                {busy === "/soc/wifi/pipeline/timer" ? "…" : timerOn ? "DISABLE" : "ENABLE"}
              </Text>
            </Pressable>
          </View>

          <Pressable
            onPress={() => pipelineAction("/soc/wifi/pipeline/run")}
            disabled={busy !== null}
            style={({ pressed }) => ({
              alignItems: "center",
              paddingVertical: 11,
              borderRadius: 8,
              backgroundColor: ACCENT + "18",
              borderWidth: 1,
              borderColor: ACCENT + "44",
              marginBottom: 12,
              opacity: pressed || busy !== null ? 0.6 : 1,
            })}
          >
            <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 11, fontWeight: "bold", letterSpacing: 2 }}>
              {busy === "/soc/wifi/pipeline/run" ? "STARTING…" : "▶ RUN PIPELINE NOW"}
            </Text>
          </Pressable>

          {/* verdicts */}
          {pipeline && pipeline.verdicts.length > 0 ? (
            <View style={{ marginBottom: 12 }}>
              {pipeline.verdicts.map((v) => {
                const cracked = v.verdict.startsWith("CRACKED:");
                const failed = v.verdict.startsWith("FAILED");
                return (
                  <View
                    key={v.file}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingVertical: 8,
                      borderBottomWidth: 1,
                      borderBottomColor: HAIRLINE,
                    }}
                  >
                    <Text style={{ color: colors.gray[200], fontFamily: MONO, fontSize: 10, flex: 1, paddingRight: 8 }} numberOfLines={1}>
                      {safe(v.ssid)}
                    </Text>
                    <Text
                      style={{
                        color: cracked ? colors.success : failed ? colors.warning : colors.gray[400],
                        fontFamily: MONO,
                        fontSize: 10,
                        fontWeight: "bold",
                        flex: 1.6,
                        textAlign: "right",
                      }}
                      numberOfLines={1}
                    >
                      {cracked ? safe(v.verdict.slice("CRACKED:".length)) : safe(v.verdict)}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          {/* log tail */}
          {pipeline && pipeline.log_tail.length > 0 ? (
            <View style={{ backgroundColor: colors.gray[850], borderRadius: 6, padding: 10 }}>
              {pipeline.log_tail.slice(-5).map((l, i) => (
                <Text key={i} style={{ color: colors.gray[500], fontFamily: MONO, fontSize: 8, lineHeight: 12 }} numberOfLines={1}>
                  {safe(l)}
                </Text>
              ))}
            </View>
          ) : null}

          {pipeError ? (
            <Text style={{ color: colors.error, fontFamily: MONO, fontSize: 9, marginTop: 8 }}>{pipeError}</Text>
          ) : null}
        </View>
      </ScrollView>
      <StatusBar style="light" />
    </View>
  );
}

// ── Shared pieces ──

function BackRow({ onBack }: { onBack: () => void }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 16, paddingVertical: 10 }}>
      <Pressable onPress={onBack} hitSlop={16} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1, flexDirection: "row", alignItems: "center", gap: 4 })}>
        <Text style={{ color: colors.gray[300], fontSize: 14 }}>‹</Text>
        <Text style={{ color: colors.gray[300], fontFamily: MONO, fontSize: 11 }}>BACK</Text>
      </Pressable>
    </View>
  );
}

function MicroLabel({ label }: { label: string }) {
  return (
    <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, letterSpacing: 2, marginBottom: 6, marginTop: 8 }}>
      {label}
    </Text>
  );
}

function Chip({ label, color }: { label: string; color: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: withAlpha(color, 0.12),
      }}
    >
      <Text style={{ color, fontFamily: MONO, fontSize: 8, fontWeight: "bold", letterSpacing: 1 }}>{label}</Text>
    </View>
  );
}

function StatCell({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.gray[850],
        borderRadius: 8,
        borderWidth: 1,
        borderColor: HAIRLINE,
        paddingVertical: 10,
        alignItems: "center",
      }}
    >
      <Text style={{ color, fontFamily: MONO, fontSize: 18, fontWeight: "bold" }}>{value}</Text>
      <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 8, letterSpacing: 1, marginTop: 2 }}>{label}</Text>
    </View>
  );
}
