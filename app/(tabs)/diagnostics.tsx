/**
 * HX-12 DIAGNOSTICS TERMINAL
 * ─────────────────────────────────────────────────────────
 * Runs layered network + backend tests and renders a live,
 * colour-coded terminal log so you can instantly see which
 * step is failing and why.
 * ─────────────────────────────────────────────────────────
 */
import { supabase } from '@/lib/supabase';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import * as Network from 'expo-network';
import React, { useCallback, useRef, useState } from 'react';
import {
    ActivityIndicator,
    Animated,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    View,
} from 'react-native';

// ─── TYPES ────────────────────────────────────────────────
type Level = 'info' | 'ok' | 'warn' | 'error' | 'sep';
type LogLine = {
    id: number;
    ts: string;
    level: Level;
    text: string;
};

const COLOR: Record<Level, string> = {
    info: '#A0C4FF',
    ok: '#00E676',
    warn: '#FFD740',
    error: '#FF5252',
    sep: '#333',
};

let _id = 0;
const mkLine = (level: Level, text: string): LogLine => ({
    id: _id++,
    ts: new Date().toISOString().slice(11, 23), // HH:MM:SS.mmm
    level,
    text,
});

// ─── TEST HELPERS ─────────────────────────────────────────
/** Wraps fetch so we get status + timing, or a detailed error. */
async function probeFetch(
    url: string,
    opts: RequestInit = {},
    timeoutMs = 8000
): Promise<{ status: number; ok: boolean; ms: number }> {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = Date.now();
    try {
        const res = await fetch(url, { ...opts, signal: controller.signal });
        return { status: res.status, ok: res.ok, ms: Date.now() - t0 };
    } finally {
        clearTimeout(tid);
    }
}

// ─── SCREEN ───────────────────────────────────────────────
export default function DiagnosticsScreen() {
    const [lines, setLines] = useState<LogLine[]>([]);
    const [running, setRunning] = useState(false);
    const [copied, setCopied] = useState(false);
    const scrollRef = useRef<ScrollView>(null);
    const pulseAnim = useRef(new Animated.Value(1)).current;

    // ── append a log line ──────────────────────────────────
    const push = useCallback(
        (level: Level, text: string) => {
            setLines(prev => {
                const next = [...prev, mkLine(level, text)];
                return next;
            });
            // auto-scroll
            setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 60);
        },
        []
    );

    const sep = (label = '') =>
        push('sep', label ? `──── ${label} ────` : '─'.repeat(44));

    // ── copy all logs to clipboard ─────────────────────────
    const copyLogs = async () => {
        const text = lines
            .map(l => `[${l.ts}] [${l.level.toUpperCase()}] ${l.text}`)
            .join('\n');
        await Clipboard.setStringAsync(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    // ── pulse while running ────────────────────────────────
    const startPulse = () => {
        Animated.loop(
            Animated.sequence([
                Animated.timing(pulseAnim, { toValue: 0.5, duration: 600, useNativeDriver: true }),
                Animated.timing(pulseAnim, { toValue: 1, duration: 600, useNativeDriver: true }),
            ])
        ).start();
    };
    const stopPulse = () => {
        pulseAnim.stopAnimation();
        pulseAnim.setValue(1);
    };

    // ══════════════════════════════════════════════════════
    //  MAIN DIAGNOSTIC SUITE
    // ══════════════════════════════════════════════════════
    const runAll = async () => {
        if (running) return;
        setRunning(true);
        setLines([]);
        startPulse();

        push('info', '╔══════════════════════════════════════════╗');
        push('info', '║      HX-12  DIAGNOSTIC  TERMINAL         ║');
        push('info', '╚══════════════════════════════════════════╝');
        push('info', `Platform : ${Platform.OS} ${Platform.Version}`);
        push('info', `Started  : ${new Date().toLocaleString()}`);
        sep();

        // ── TEST 0: Local Network State ─────────────────────
        sep('TEST 0 · Network State');
        try {
            const netState = await Network.getNetworkStateAsync();
            push('info', `  Connected : ${netState.isConnected}`);
            push('info', `  Internet  : ${netState.isInternetReachable}`);
            push('info', `  Type      : ${netState.type}`);
            if (!netState.isConnected) {
                push('error', '  ✖  Device is OFFLINE — all network tests will fail');
            } else {
                push('ok', '  ✔  Network adapter is UP');
            }
        } catch (e: any) {
            push('warn', `  ⚠  expo-network unavailable: ${e.message}`);
        }

        // ── TEST 1: Basic Internet (google) ─────────────────
        sep('TEST 1 · Internet Reachability');
        try {
            push('info', '  → fetching https://clients3.google.com/generate_204 …');
            const r = await probeFetch('https://clients3.google.com/generate_204', { method: 'HEAD' });
            push('ok', `  ✔  Status ${r.status}  (${r.ms} ms)`);
        } catch (e: any) {
            push('error', `  ✖  FAIL — ${e.name}: ${e.message}`);
            if (e.name === 'AbortError') {
                push('warn', '      → Request timed out (>8 s). Check Wi-Fi / mobile data.');
            }
            push('warn', '      → All subsequent tests may also fail.');
        }

        // ── TEST 2: Supabase URL reachable ──────────────────
        sep('TEST 2 · Supabase Host Reachability');
        const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
        push('info', `  URL configured: ${supabaseUrl || '(EMPTY — check .env)'}`);
        if (!supabaseUrl) {
            push('error', '  ✖  EXPO_PUBLIC_SUPABASE_URL is not set in .env!');
        } else {
            try {
                push('info', `  → HEAD ${supabaseUrl}/rest/v1/ …`);
                const r = await probeFetch(`${supabaseUrl}/rest/v1/`, { method: 'HEAD' });
                push('ok', `  ✔  Supabase host reachable — HTTP ${r.status}  (${r.ms} ms)`);
                if (r.status === 401) {
                    push('warn', '      → 401 is expected without auth header — host IS reachable');
                }
            } catch (e: any) {
                push('error', `  ✖  FAIL — ${e.name}: ${e.message}`);
                push('warn', '      → Possible causes:');
                push('warn', '          1. Wrong EXPO_PUBLIC_SUPABASE_URL in .env');
                push('warn', '          2. Supabase project is paused (check dashboard)');
                push('warn', '          3. Android cleartext / SSL pinning blocking HTTPS');
            }
        }

        // ── TEST 3: Anon Key / Auth header ─────────────────
        sep('TEST 3 · Anon Key Authentication');
        const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';
        push('info', `  Anon key set: ${anonKey ? 'YES (length ' + anonKey.length + ')' : 'NO ← check .env'}`);
        if (supabaseUrl && anonKey) {
            try {
                push('info', '  → GET /rest/v1/ with apikey header …');
                const r = await probeFetch(`${supabaseUrl}/rest/v1/`, {
                    method: 'GET',
                    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
                });
                push('ok', `  ✔  Auth header accepted — HTTP ${r.status}  (${r.ms} ms)`);
            } catch (e: any) {
                push('error', `  ✖  FAIL — ${e.name}: ${e.message}`);
            }
        }

        // ── TEST 4: Supabase DB Read ────────────────────────
        sep('TEST 4 · Database Read (sos_alerts)');
        try {
            push('info', '  → supabase.from("sos_alerts").select("id").limit(1) …');
            const t0 = Date.now();
            const { data, error } = await supabase
                .from('sos_alerts')
                .select('id')
                .limit(1)
                .maybeSingle();
            const ms = Date.now() - t0;
            if (error) throw error;
            push('ok', `  ✔  Read OK (${ms} ms) — row: ${data ? JSON.stringify(data) : 'table empty or no rows'}`);
        } catch (e: any) {
            push('error', `  ✖  FAIL — ${e?.code ?? ''} ${e?.message}`);
            push('warn', '      → Possible causes:');
            push('warn', '          • Table "sos_alerts" does not exist yet');
            push('warn', '          • Row Level Security blocks SELECT — run fix_rls.sql');
            push('warn', '          • Network error (see Tests 1-3)');
            if (e?.hint) push('warn', `          • Hint: ${e.hint}`);
        }

        // ── TEST 5: Supabase DB Write ───────────────────────
        sep('TEST 5 · Database Write (INSERT + DELETE)');
        let testRowId: string | null = null;
        try {
            push('info', '  → INSERT into sos_alerts (lat, lng, status) …');
            const t0 = Date.now();
            const { data, error } = await supabase
                .from('sos_alerts')
                .insert([{ lat: 0.0, lng: 0.0, status: '_diag_test_' }])
                .select('id')
                .single();
            const ms = Date.now() - t0;
            if (error) throw error;
            testRowId = data?.id;
            push('ok', `  ✔  INSERT OK (${ms} ms) — id: ${testRowId}`);
        } catch (e: any) {
            push('error', `  ✖  INSERT FAIL — ${e?.code ?? ''} ${e?.message}`);
            push('warn', '      → RLS policy may block anonymous INSERT.');
            push('warn', '          Run fix_rls_for_demo.sql in Supabase Dashboard.');
            if (e?.hint) push('warn', `          Hint: ${e.hint}`);
        }

        if (testRowId) {
            try {
                push('info', `  → DELETE row id=${testRowId} (cleanup) …`);
                await supabase.from('sos_alerts').delete().eq('id', testRowId);
                push('ok', '  ✔  DELETE OK — test row cleaned up');
            } catch (e: any) {
                push('warn', `  ⚠  Could not clean up test row: ${e?.message}`);
            }
        }

        // ── TEST 6: Supabase Storage Upload ────────────────
        sep('TEST 6 · Storage Bucket Upload (sos-evidence)');
        const testFile = `_diag_${Date.now()}.bin`;
        try {
            push('info', `  → Uploading 4-byte dummy file "${testFile}" …`);
            const t0 = Date.now();
            const { error } = await supabase.storage
                .from('sos-evidence')
                .upload(testFile, new Uint8Array([0xde, 0xad, 0xbe, 0xef]), {
                    contentType: 'application/octet-stream',
                    upsert: true,
                });
            const ms = Date.now() - t0;
            if (error) throw error;
            push('ok', `  ✔  Storage upload OK (${ms} ms)`);
            // clean up
            await supabase.storage.from('sos-evidence').remove([testFile]);
            push('ok', '  ✔  Cleanup OK');
        } catch (e: any) {
            push('error', `  ✖  Storage FAIL — ${e?.message ?? e}`);
            push('warn', '      → Error: "new row violates RLS" means storage RLS is ON.');
            push('warn', '          In Dashboard → Storage → sos-evidence → Policies:');
            push('warn', '          Add INSERT policy for "anon" role (or "authenticated").');
            push('warn', '      → Error: "bucket not found" means bucket doesn\'t exist yet.');
            push('warn', '          Create bucket "sos-evidence" (public or private).');
            if (e?.statusCode) push('warn', `          HTTP Status: ${e.statusCode}`);
        }

        // ── TEST 7: FileSystem write/read ──────────────────
        sep('TEST 7 · FileSystem (expo-file-system)');
        const fsPath = `${FileSystem.cacheDirectory}_diag_test.txt`;
        try {
            push('info', `  → Writing test file to: ${fsPath}`);
            await FileSystem.writeAsStringAsync(fsPath, 'HX12_DIAG_OK', {
                encoding: FileSystem.EncodingType.UTF8,
            });
            const content = await FileSystem.readAsStringAsync(fsPath);
            if (content === 'HX12_DIAG_OK') {
                push('ok', '  ✔  FileSystem read/write OK');
            } else {
                push('error', `  ✖  Content mismatch: "${content}"`);
            }
            await FileSystem.deleteAsync(fsPath, { idempotent: true });
        } catch (e: any) {
            push('error', `  ✖  FileSystem FAIL — ${e.message}`);
            push('warn', '      → Ensure expo-file-system is installed: npx expo install expo-file-system');
        }

        // ── TEST 8: Supabase Realtime ──────────────────────
        sep('TEST 8 · Supabase Realtime Handshake');
        await new Promise<void>(resolve => {
            const timeout = setTimeout(() => {
                push('warn', '  ⚠  TIMEOUT — Realtime did not connect in 5 s');
                push('warn', '      → Check project is not paused, and Realtime is enabled.');
                supabase.removeChannel(ch);
                resolve();
            }, 5000);

            const ch = supabase
                .channel('_hx12_diag_realtime_')
                .subscribe(status => {
                    push('info', `  Realtime status → ${status}`);
                    if (status === 'SUBSCRIBED') {
                        push('ok', '  ✔  Realtime connected');
                        clearTimeout(timeout);
                        supabase.removeChannel(ch);
                        resolve();
                    }
                    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
                        push('error', `  ✖  Realtime error: ${status}`);
                        clearTimeout(timeout);
                        supabase.removeChannel(ch);
                        resolve();
                    }
                });
        });

        // ── SUMMARY ────────────────────────────────────────
        sep('SUMMARY');
        const errors = lines.filter(l => l.level === 'error');
        const warns = lines.filter(l => l.level === 'warn');
        if (errors.length === 0) {
            push('ok', `  ✔  All tests passed (${warns.length} warnings)`);
        } else {
            push('error', `  ✖  ${errors.length} error(s), ${warns.length} warning(s)`);
            push('warn', '      Scroll up and look for ✖ lines for root causes.');
        }
        push('info', `Finished : ${new Date().toLocaleString()}`);
        sep();

        stopPulse();
        setRunning(false);
    };

    // ─── RENDER ───────────────────────────────────────────
    return (
        <View style={s.root}>
            {/* ── TOP BAR ── */}
            <View style={s.topBar}>
                <View style={s.titleRow}>
                    <Animated.View style={[s.led, { opacity: pulseAnim, backgroundColor: running ? '#FF5252' : '#00E676' }]} />
                    <Text style={s.title}>DIAGNOSTICS TERMINAL</Text>
                </View>
                <Text style={s.sub}>HX-12 · Network & Backend Test Suite</Text>
            </View>

            {/* ── LOG AREA ── */}
            <ScrollView
                ref={scrollRef}
                style={s.logArea}
                contentContainerStyle={s.logContent}
            >
                {lines.length === 0 ? (
                    <Text style={s.placeholder}>
                        {'> Press RUN to start diagnostics...\n> All tests stream live here.'}
                    </Text>
                ) : (
                    lines.map(l => (
                        <Text key={l.id} style={[s.line, { color: l.level === 'sep' ? COLOR.sep : COLOR[l.level] }]}>
                            {l.level !== 'sep' && (
                                <Text style={s.ts}>{l.ts} </Text>
                            )}
                            {l.text}
                        </Text>
                    ))
                )}
                {running && (
                    <View style={s.spinnerRow}>
                        <ActivityIndicator color="#A0C4FF" size="small" />
                        <Text style={s.spinnerText}> running…</Text>
                    </View>
                )}
            </ScrollView>

            {/* ── BOTTOM BUTTONS ── */}
            <View style={s.btnRow}>
                <Pressable
                    style={[s.btn, s.btnRun, running && s.btnDisabled]}
                    onPress={runAll}
                    disabled={running}
                >
                    <Text style={s.btnText}>{running ? '⏳ RUNNING…' : '▶  RUN ALL TESTS'}</Text>
                </Pressable>

                <Pressable
                    style={[s.btn, s.btnSecondary]}
                    onPress={copyLogs}
                    disabled={lines.length === 0}
                >
                    <Text style={[s.btnText, { color: copied ? '#00E676' : '#A0C4FF' }]}>
                        {copied ? '✔ COPIED' : '⎘  COPY LOG'}
                    </Text>
                </Pressable>

                <Pressable
                    style={[s.btn, s.btnSecondary]}
                    onPress={() => setLines([])}
                    disabled={lines.length === 0}
                >
                    <Text style={[s.btnText, { color: '#FF5252' }]}>✕  CLEAR</Text>
                </Pressable>
            </View>
        </View>
    );
}

// ─── STYLES ───────────────────────────────────────────────
const s = StyleSheet.create({
    root: {
        flex: 1,
        backgroundColor: '#080808',
    },
    topBar: {
        paddingTop: 56,
        paddingBottom: 12,
        paddingHorizontal: 16,
        borderBottomWidth: 1,
        borderBottomColor: '#1a1a1a',
        backgroundColor: '#0d0d0d',
    },
    titleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    led: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    title: {
        color: '#00E676',
        fontSize: 13,
        fontWeight: '900',
        letterSpacing: 4,
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
    },
    sub: {
        color: '#444',
        fontSize: 10,
        letterSpacing: 2,
        marginTop: 4,
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
    },
    logArea: {
        flex: 1,
        padding: 12,
    },
    logContent: {
        paddingBottom: 20,
    },
    placeholder: {
        color: '#333',
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
        fontSize: 12,
        lineHeight: 22,
        marginTop: 20,
    },
    line: {
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
        fontSize: 11,
        lineHeight: 18,
    },
    ts: {
        color: '#444',
        fontSize: 10,
    },
    spinnerRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 8,
    },
    spinnerText: {
        color: '#A0C4FF',
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
        fontSize: 11,
    },
    btnRow: {
        flexDirection: 'row',
        padding: 12,
        gap: 8,
        borderTopWidth: 1,
        borderTopColor: '#1a1a1a',
        backgroundColor: '#0d0d0d',
    },
    btn: {
        flex: 1,
        paddingVertical: 12,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
    },
    btnRun: {
        backgroundColor: '#0a2a0a',
        borderColor: '#00E676',
        flex: 2,
    },
    btnSecondary: {
        backgroundColor: '#0d0d0d',
        borderColor: '#222',
    },
    btnDisabled: {
        opacity: 0.4,
    },
    btnText: {
        color: '#00E676',
        fontWeight: '900',
        fontSize: 11,
        letterSpacing: 1.5,
        fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace',
    },
});
