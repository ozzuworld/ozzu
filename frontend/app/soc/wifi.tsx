// soc/wifi.tsx — WiFi handshake capture console (KK ask 2026-12-01).
//
// The capture flow KK described, as a pushed screen off the SOC board:
//   device (bridge-01) → wifi card → mode/channel/seconds → run → verdict
//
// Data: GET /soc/wifi/interfaces (radios on bridge-01 metal) + POST /soc/wifi/capture.
// GATES are enforced SERVER-SIDE (wifi.js): the lifeline card is never capturable,
// deauth requires an engagement whose scope names the target. This screen only
// surfaces those gates — it cannot widen them.
//
// Visual language: the SOC board's ventures-style cards (gray[800], hairline
// border, left accent rail) + mono chips + uppercase micro labels.

import { useState, useCallback, useEffect, useRef } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { getBridgeUrl, getAuthHeaders } from "../../lib/bridge-api";
import { colors, withAlpha } from "../../lib/design-tokens";
import { safe } from "../../components/soc/safe";

const ACCENT = colors.accent;
const HAIRLINE = "rgba(255,255,255,0.04)";
const MONO = "monospace";

// ── Types (mirror routes/wifi.js) ──

interface WifiIface {
  name: string;
  mac: string;
  state: string;
  driver: string | null;
  type: string | null;
  channel: number | null;
  role: "lifeline" | "attack" | "lab" | "other";
  capturable: boolean;
}

interface InterfacesResponse {
  host: string;
  lifeline_mac: string;
  count: number;
  interfaces: WifiIface[];
}

interface CaptureResult {
  host: string;
  iface: string;
  mode: string;
  channel: string;
  seconds: number;
  dir: string | null;
  packets: string | null;
  exit_reason: string | null;
  hash_lines: number;
  eapol: number;
  pmkid: number;
  ssid: string | null;
  hash_head: string | null;
  convert_log: string | null;
  captured: boolean;
}

const ROLE_META: Record<WifiIface["role"], { label: string; color: string }> = {
  lifeline: { label: "LIFELINE", color: colors.warning },
  attack: { label: "ATTACK", color: ACCENT },
  lab: { label: "LAB", color: colors.status.in_progress },
  other: { label: "OTHER", color: colors.gray[400] },
};

const MODES = [
  { key: "passive", label: "PASSIVE" },
  { key: "reauth", label: "REAUTH" },
  { key: "deauth", label: "DEAUTH" },
] as const;
type Mode = typeof MODES[number]["key"];

// ── Screen ──

export default function WifiCaptureScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [ifaces, setIfaces] = useState<WifiIface[] | null>(null);
  const [hostInfo, setHostInfo] = useState<InterfacesResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const [mode, setMode] = useState<Mode>("passive");
  const [channel, setChannel] = useState("6a");
  const [seconds, setSeconds] = useState("60");
  const [bssid, setBssid] = useState("");
  const [engagementId, setEngagementId] = useState("");

  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CaptureResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const loadInterfaces = useCallback(async () => {
    setLoadError(null);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(`${getBridgeUrl()}/soc/wifi/interfaces`, {
        headers: getAuthHeaders(),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        setLoadError(`bridge answered ${res.status} — is the wifi route deployed? (needs bridge restart)`);
        return;
      }
      const data: InterfacesResponse = await res.json();
      setHostInfo(data);
      setIfaces(data.interfaces || []);
      // Auto-select: the attack card first, else the first capturable radio.
      const pick =
        (data.interfaces || []).find((i) => i.role === "attack") ||
        (data.interfaces || []).find((i) => i.capturable);
      setSelected((prev) => prev || pick?.name || null);
    } catch (e: any) {
      if (e?.name !== "AbortError") {
        setLoadError("bridge-01 unreachable — check WG / the bridge container");
      }
    } finally {
      clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    loadInterfaces();
    return () => abortRef.current?.abort();
  }, [loadInterfaces]);

  const selectedIface = ifaces?.find((i) => i.name === selected) || null;

  const runCapture = useCallback(async () => {
    if (!selectedIface) return;
    const secs = Math.min(600, Math.max(10, parseInt(seconds, 10) || 60));
    setRunning(true);
    setResult(null);
    setRunError(null);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const timer = setTimeout(() => ctrl.abort(), secs * 1000 + 150000);
    try {
      const res = await fetch(`${getBridgeUrl()}/soc/wifi/capture`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({
          iface: selectedIface.name,
          channel,
          mode,
          seconds: secs,
          bssid: mode === "deauth" ? bssid : undefined,
          engagement_id: mode === "deauth" ? engagementId : undefined,
        }),
        signal: ctrl.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setRunError(`${res.status} · ${safe(body.error, "capture failed")}${body.detail ? `\n\n${safe(body.detail)}` : ""}`);
        return;
      }
      setResult(body as CaptureResult);
    } catch (e: any) {
      if (e?.name === "AbortError") setRunError("capture timed out — no result returned");
      else setRunError(`network error: ${safe(e?.message, String(e))}`);
    } finally {
      clearTimeout(timer);
      setRunning(false);
    }
  }, [selectedIface, channel, mode, seconds, bssid, engagementId]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.gray[850], paddingTop: insets.top }}>
      <BackRow onBack={() => router.back()} />

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: 16, paddingBottom: 48 }}
        showsVerticalScrollIndicator={false}
      >
        {/* Header — same shape as the chain screen header */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 4 }}>
          <Text style={{ fontSize: 26 }}>📡</Text>
          <View style={{ flex: 1 }}>
            <Text style={{ color: colors.gray[50], fontSize: 16, fontWeight: "700" }}>WIFI CAPTURE</Text>
            <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, letterSpacing: 1, marginTop: 2 }}>
              HANDSHAKE GRAB → .16800 VERDICT FILE
            </Text>
          </View>
        </View>
        <Text style={{ color: colors.gray[300], fontSize: 12, lineHeight: 17, marginBottom: 20 }}>
          Pick the card, set the technique, run. Captures land in{" "}
          <Text style={{ fontFamily: MONO, color: colors.gray[300] }}>private/wifi-audit/evidence/captures</Text>{" "}
          on bridge-01. Deauth is gated by engagement scope — server-side, this screen cannot widen it.
        </Text>

        {/* ── DEVICE ── */}
        <MicroLabel label="DEVICE" />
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
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1 }}>
              <Text style={{ fontSize: 20 }}>🖥️</Text>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.gray[50], fontSize: 15, fontWeight: "600" }}>
                  bridge-01{hostInfo ? ` · ${safe(hostInfo.count)} radio(s)` : ""}
                </Text>
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginTop: 2 }}>
                  10.9.0.5 · metal host · radios live here (cloud bridge has none)
                </Text>
              </View>
            </View>
            <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 10, fontWeight: "bold" }}>✓</Text>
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
            marginBottom: 8,
          }}
        >
          {loadError ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: colors.error, fontFamily: MONO, fontSize: 11, lineHeight: 16 }}>{loadError}</Text>
              <Pressable
                onPress={loadInterfaces}
                style={({ pressed }) => ({
                  alignSelf: "flex-start",
                  marginTop: 10,
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  borderRadius: 6,
                  backgroundColor: ACCENT + "22",
                  borderWidth: 1,
                  borderColor: ACCENT + "44",
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 10, fontWeight: "bold" }}>RETRY</Text>
              </Pressable>
            </View>
          ) : ifaces === null ? (
            <View style={{ padding: 14, flexDirection: "row", alignItems: "center", gap: 10 }}>
              <ActivityIndicator size="small" color={ACCENT} />
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 11 }}>SCANNING RADIOS ON BRIDGE-01…</Text>
            </View>
          ) : ifaces.length === 0 ? (
            <View style={{ padding: 14 }}>
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 11 }}>no radios reported</Text>
            </View>
          ) : (
            ifaces.map((i, idx) => {
              const meta = ROLE_META[i.role];
              const isSel = selected === i.name;
              const row = (
                <>
                  <View style={{ flex: 1, paddingRight: 10 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Text style={{ color: isSel ? colors.gray[50] : colors.gray[300], fontFamily: MONO, fontSize: 13, fontWeight: isSel ? "700" : "400", flexShrink: 1 }} numberOfLines={1}>
                        {safe(i.name)}
                      </Text>
                      <Chip label={meta.label} color={isSel ? meta.color : colors.gray[400]} />
                    </View>
                    <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginTop: 3 }} numberOfLines={1}>
                      {safe(i.mac)} · {safe(i.driver, "?")}{i.type ? ` · ${safe(i.type)}` : ""}{i.channel ? ` · ch ${i.channel}` : ""}
                    </Text>
                    {i.role === "lifeline" ? (
                      <Text style={{ color: colors.warning, fontFamily: MONO, fontSize: 9, marginTop: 3, letterSpacing: 0.5 }}>
                        CONNECTIVITY CARD — NEVER CAPTURED (MGMT LIFELINE)
                      </Text>
                    ) : null}
                  </View>
                  <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: isSel ? meta.color : colors.gray[600] }} />
                </>
              );
              const rowStyle = {
                flexDirection: "row" as const,
                alignItems: "center" as const,
                padding: 14,
                borderBottomWidth: idx < ifaces.length - 1 ? 1 : 0,
                borderBottomColor: HAIRLINE,
                opacity: i.capturable ? 1 : 0.55,
              };
              return i.capturable ? (
                <Pressable
                  key={i.name}
                  onPress={() => { setSelected(i.name); setResult(null); setRunError(null); }}
                  style={({ pressed }) => [{ ...rowStyle, backgroundColor: isSel ? ACCENT + "10" : "transparent", opacity: pressed ? 0.8 : 1 }]}
                >
                  {row}
                </Pressable>
              ) : (
                <View key={i.name} style={rowStyle}>{row}</View>
              );
            })
          )}
        </View>

        {/* ── CAPTURE CONFIG ── */}
        {selectedIface ? (
          <>
            <MicroLabel label="TECHNIQUE" />
            <View
              style={{
                backgroundColor: colors.gray[800],
                borderRadius: 10,
                borderWidth: 1,
                borderColor: HAIRLINE,
                borderLeftWidth: 3,
                borderLeftColor: ROLE_META[selectedIface.role].color,
                padding: 14,
                marginBottom: 8,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
                <Text style={{ color: colors.gray[50], fontFamily: MONO, fontSize: 13, fontWeight: "700" }}>{safe(selectedIface.name)}</Text>
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10 }}>monitor via hcxdumptool v7</Text>
              </View>
              <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10, marginBottom: 12 }}>
                {selectedIface.role === "lab"
                  ? "LAB RADIO — REAUTH restarts our own OZZU-TEST client"
                  : selectedIface.role === "attack"
                    ? "RTL8812AU — PASSIVE capture works today; DEAUTH needs aircrack-ng (KK approval)"
                    : "capturable radio"}
              </Text>

              {/* Mode pills — same language as the SOC sub-tabs */}
              <View style={{ flexDirection: "row", gap: 6, marginBottom: 12 }}>
                {MODES.map((m) => (
                  <Pressable
                    key={m.key}
                    onPress={() => { setMode(m.key); setResult(null); setRunError(null); }}
                    style={({ pressed }) => ({
                      paddingHorizontal: 14,
                      paddingVertical: 7,
                      borderRadius: 6,
                      backgroundColor: mode === m.key ? ACCENT + "22" : "transparent",
                      borderWidth: 1,
                      borderColor: mode === m.key ? ACCENT + "44" : "transparent",
                      opacity: pressed ? 0.7 : 1,
                    })}
                  >
                    <Text
                      style={{
                        color: mode === m.key ? ACCENT : colors.gray[400],
                        fontFamily: MONO,
                        fontSize: 10,
                        fontWeight: "bold",
                        letterSpacing: 1,
                      }}
                    >
                      {m.label}
                    </Text>
                  </Pressable>
                ))}
              </View>

              <View style={{ flexDirection: "row", gap: 10 }}>
                <Field label="CHANNEL" value={channel} onChange={setChannel} placeholder="6a" flex={1} />
                <Field label="SECONDS" value={seconds} onChange={setSeconds} placeholder="60" flex={1} numeric />
              </View>

              {mode === "deauth" ? (
                <>
                  <View style={{ flexDirection: "row", gap: 10, marginTop: 10 }}>
                    <Field label="BSSID" value={bssid} onChange={setBssid} placeholder="AA:BB:CC:DD:EE:FF" flex={1.4} />
                    <Field label="ENGAGEMENT" value={engagementId} onChange={setEngagementId} placeholder="dir_…" flex={1} />
                  </View>
                  <Text style={{ color: colors.warning, fontFamily: MONO, fontSize: 9, marginTop: 8, lineHeight: 13 }}>
                    SERVER GATE: engagement scope must NAME this bssid (owner-signed scope or client SOW) — otherwise 403.
                  </Text>
                </>
              ) : null}

              <Pressable
                onPress={runCapture}
                disabled={running}
                style={({ pressed }) => ({
                  marginTop: 14,
                  alignItems: "center",
                  paddingVertical: 12,
                  borderRadius: 8,
                  backgroundColor: ACCENT + "18",
                  borderWidth: 1,
                  borderColor: ACCENT + "44",
                  opacity: pressed || running ? 0.6 : 1,
                })}
              >
                {running ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <ActivityIndicator size="small" color={ACCENT} />
                    <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 12, fontWeight: "bold", letterSpacing: 2 }}>
                      CAPTURING CH {safe(channel)}…
                    </Text>
                  </View>
                ) : (
                  <Text style={{ color: ACCENT, fontFamily: MONO, fontSize: 12, fontWeight: "bold", letterSpacing: 2 }}>
                    ▶ RUN CAPTURE
                  </Text>
                )}
              </Pressable>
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
              CAPTURE REFUSED / FAILED
            </Text>
            <Text style={{ color: colors.gray[200], fontFamily: MONO, fontSize: 11, lineHeight: 16 }}>{runError}</Text>
          </View>
        ) : null}

        {/* ── RESULT ── */}
        {result ? (
          <>
            <MicroLabel label="VERDICT" />
            <View
              style={{
                backgroundColor: colors.gray[800],
                borderRadius: 10,
                borderWidth: 1,
                borderColor: HAIRLINE,
                borderLeftWidth: 3,
                borderLeftColor: result.captured ? colors.success : colors.warning,
                padding: 14,
                marginBottom: 8,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                <Text
                  style={{
                    color: result.captured ? colors.success : colors.warning,
                    fontFamily: MONO,
                    fontSize: 15,
                    fontWeight: "bold",
                    letterSpacing: 1,
                  }}
                >
                  {result.captured ? "◉ HANDSHAKE CAPTURED" : "○ NO HANDSHAKE"}
                </Text>
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 10 }}>
                  {safe(result.ssid, "")} · ch {safe(result.channel)} · {safe(result.mode).toUpperCase()}
                </Text>
              </View>

              <View style={{ flexDirection: "row", gap: 10, marginBottom: 12 }}>
                <StatCell label="HASHES" value={String(result.hash_lines)} color={result.captured ? colors.success : colors.gray[300]} />
                <StatCell label="EAPOL" value={String(result.eapol)} color={colors.gray[300]} />
                <StatCell label="PMKID" value={String(result.pmkid)} color={colors.gray[300]} />
              </View>

              {result.dir ? (
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, marginBottom: 4 }} numberOfLines={1}>
                  {safe(result.dir)}
                </Text>
              ) : null}
              {result.hash_head ? (
                <Text style={{ color: colors.gray[300], fontFamily: MONO, fontSize: 9, lineHeight: 13 }} numberOfLines={2}>
                  {safe(result.hash_head).slice(0, 64)}…
                </Text>
              ) : null}
              {!result.captured && result.exit_reason ? (
                <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, marginTop: 6, lineHeight: 13 }} numberOfLines={2}>
                  {safe(result.exit_reason)}
                </Text>
              ) : null}
            </View>
            <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, marginBottom: 8, paddingHorizontal: 2 }}>
              NEXT: run crack-verdict.sh against the .16800 on the GPU (auto: hash file → CRACKED / NOT-CRACKED / FAILED).
            </Text>
          </>
        ) : null}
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

function Field({
  label,
  value,
  onChange,
  placeholder,
  flex = 1,
  numeric = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  flex?: number;
  numeric?: boolean;
}) {
  return (
    <View style={{ flex }}>
      <Text style={{ color: colors.gray[400], fontFamily: MONO, fontSize: 9, letterSpacing: 1, marginBottom: 5 }}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.gray[600]}
        keyboardType={numeric ? "number-pad" : "default"}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          backgroundColor: colors.gray[850],
          borderWidth: 1,
          borderColor: colors.gray[600],
          borderRadius: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          color: colors.gray[50],
          fontFamily: MONO,
          fontSize: 12,
        }}
      />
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
