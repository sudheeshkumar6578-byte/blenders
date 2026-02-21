import { supabase } from '@/lib/supabase';
import { CameraView, useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as FileSystem from 'expo-file-system';
import * as Location from 'expo-location';
import { decode } from 'base-64';
import React, { useEffect, useRef, useState } from 'react';
import {
    Alert,
    Animated,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    View,
} from 'react-native';

// ─── TYPES ────────────────────────────────────────────────────────────────────
type LogEntry = { ts: string; ok: boolean; msg: string };

export default function DashboardScreen() {

    // --- PERMISSIONS ---
    const [cameraPermission, requestCameraPermission] = useCameraPermissions();
    const [micPermission, requestMicPermission] = useMicrophonePermissions();

    // --- SOS STATE ---
    const [isSOSActive, setIsSOSActive] = useState(false);
    const [statusText, setStatusText] = useState('System Ready');
    const [activeAlertId, setActiveAlertId] = useState<string | null>(null);

    // --- DIAGNOSTICS ---
    const [diagLogs, setDiagLogs] = useState<LogEntry[]>([]);
    const [diagRunning, setDiagRunning] = useState(false);

    // --- REFS ---
    const cameraRef = useRef<CameraView>(null);
    const pulseAnim = useRef(new Animated.Value(1)).current;

    // ─── HELPERS ─────────────────────────────────────────────────────────────
    const log = (ok: boolean, msg: string) => {
        const ts = new Date().toLocaleTimeString();
        console.log(`[HX-12 DIAG ${ok ? 'OK' : 'ERR'}] ${msg}`);
        setDiagLogs(prev => [{ ts, ok, msg }, ...prev]);
    };

    // ─── 1. INIT ──────────────────────────────────────────────────────────────
    useEffect(() => {
        (async () => {
            await requestCameraPermission();
            await requestMicPermission();
            await Location.requestForegroundPermissionsAsync();
        })();

        // REALTIME LISTENER (Supabase v2)
        const channel = supabase
            .channel('sos-alerts-channel')
            .on(
                'postgres_changes',
                { event: 'INSERT', schema: 'public', table: 'sos_alerts' },
                (_payload) => {
                    Alert.alert(
                        '🚨 NEIGHBOR SOS 🚨',
                        'Someone nearby needs help!',
                        [{ text: 'DISMISS' }]
                    );
                }
            )
            .subscribe((status) => {
                console.log('[HX-12] Realtime subscription status:', status);
            });

        return () => { supabase.removeChannel(channel); };
    }, []);

    // ─── PULSE ANIMATION ─────────────────────────────────────────────────────
    useEffect(() => {
        if (isSOSActive) {
            Animated.loop(
                Animated.sequence([
                    Animated.timing(pulseAnim, { toValue: 1.12, duration: 500, useNativeDriver: true }),
                    Animated.timing(pulseAnim, { toValue: 1, duration: 500, useNativeDriver: true }),
                ])
            ).start();
        } else {
            pulseAnim.stopAnimation();
            pulseAnim.setValue(1);
        }
    }, [isSOSActive]);

    // ─── 2. DIAGNOSTICS — runs 4 tests live on-screen ─────────────────────────
    const runDiagnostics = async () => {
        setDiagRunning(true);
        setDiagLogs([]);
        log(true, 'Starting diagnostics...');

        // TEST 1: Basic internet reachability
        try {
            log(true, 'TEST 1: Checking internet (fetch google)...');
            const res = await fetch('https://www.google.com', { method: 'HEAD' });
            log(true, `TEST 1 PASS ✅ — Status ${res.status}`);
        } catch (e: any) {
            log(false, `TEST 1 FAIL ❌ — No internet: ${e.message}`);
        }

        // TEST 2: Supabase URL reachability
        try {
            log(true, 'TEST 2: Pinging Supabase URL...');
            const url = process.env.EXPO_PUBLIC_SUPABASE_URL!;
            log(true, `         URL: ${url}`);
            const res = await fetch(`${url}/rest/v1/`, { method: 'HEAD' });
            log(true, `TEST 2 PASS ✅ — Status ${res.status}`);
        } catch (e: any) {
            log(false, `TEST 2 FAIL ❌ — Cannot reach Supabase: ${e.message}`);
        }

        // TEST 3: Supabase DB insert (the actual SOS insert)
        try {
            log(true, 'TEST 3: Inserting test row into sos_alerts...');
            const { data, error } = await supabase
                .from('sos_alerts')
                .insert([{ lat: 12.9716, lng: 77.5946, status: 'active' }])
                .select('id')
                .single();
            if (error) throw error;
            log(true, `TEST 3 PASS ✅ — Inserted id: ${data?.id}`);

            // TEST 3b: clean up the test row
            await supabase.from('sos_alerts').delete().eq('id', data.id);
            log(true, 'TEST 3b: Test row cleaned up ✅');
        } catch (e: any) {
            log(false, `TEST 3 FAIL ❌ — DB insert blocked: ${e.message}`);
            log(false, '   → FIX: Run fix_rls_for_demo.sql in Supabase Dashboard');
        }

        // TEST 4: Supabase Storage upload
        try {
            log(true, 'TEST 4: Uploading dummy file to sos-evidence...');
            const dummyBytes = new Uint8Array([0, 1, 2, 3]);
            const testFileName = `_test_${Date.now()}.bin`;
            const { error } = await supabase.storage
                .from('sos-evidence')
                .upload(testFileName, dummyBytes, { contentType: 'application/octet-stream', upsert: true });
            if (error) throw error;
            log(true, `TEST 4 PASS ✅ — Storage upload OK`);
            // clean up
            await supabase.storage.from('sos-evidence').remove([testFileName]);
        } catch (e: any) {
            log(false, `TEST 4 FAIL ❌ — Storage blocked: ${e.message}`);
            log(false, '   → FIX: Run fix_rls_for_demo.sql in Supabase Dashboard');
        }

        log(true, '─── Diagnostics complete ───');
        setDiagRunning(false);
    };

    // ─── 3. START SOS ─────────────────────────────────────────────────────────
    const startSOS = async () => {
        if (isSOSActive) return;
        setIsSOSActive(true);
        setStatusText('LOCATING...');

        try {
            const location = await Location.getCurrentPositionAsync({
                accuracy: Location.Accuracy.High,
            });
            const { latitude, longitude } = location.coords;
            setStatusText('BROADCASTING...');

            // IMMEDIATE DB INSERT — Phone 2 gets alert right now
            const { data, error: insertError } = await supabase
                .from('sos_alerts')
                .insert([{ lat: latitude, lng: longitude, status: 'active' }])
                .select('id')
                .single();

            if (insertError) throw insertError;

            setActiveAlertId(data.id);
            setStatusText('ALERT LIVE — REC');

            // Start recording in background — upload when Stop is pressed
            if (cameraRef.current) {
                cameraRef.current.recordAsync().then(async (video) => {
                    if (video?.uri) {
                        await uploadEvidence(video.uri, data.id);
                    }
                }).catch((err) => {
                    console.error('[HX-12] Camera Record Error:', err);
                });
            }
        } catch (error: any) {
            console.error('[HX-12] startSOS error:', error);
            setIsSOSActive(false);
            setStatusText('Broadcast Failed');
            Alert.alert(
                'SOS Error',
                `Step failed: ${error?.message ?? 'Unknown error'}\n\nRun DIAGNOSTICS below to find the cause.`
            );
        }
    };

    // ─── 4. STOP SOS ──────────────────────────────────────────────────────────
    const stopSOS = () => {
        if (!isSOSActive) return;
        setIsSOSActive(false);
        setStatusText('FINALIZING EVIDENCE...');
        try {
            cameraRef.current?.stopRecording();
        } catch (error: any) {
            console.error('[HX-12] stopSOS error:', error);
            setStatusText('Stop Error');
        }
    };

    // ─── 5. UPLOAD EVIDENCE (ANDROID-SAFE) ────────────────────────────────────
    const uploadEvidence = async (uri: string, alertId: string) => {
        setStatusText('SYNCING EVIDENCE...');
        try {
            // Read file as base64 — works on Android, no fetch() needed
            const base64 = await FileSystem.readAsStringAsync(uri, {
                encoding: FileSystem.EncodingType.Base64,
            });

            // Decode base64 → Uint8Array
            const binaryString = decode(base64);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
                bytes[i] = binaryString.charCodeAt(i);
            }

            const fileName = `alert_${alertId}_${Date.now()}.mp4`;

            const { error: storageError } = await supabase.storage
                .from('sos-evidence')
                .upload(fileName, bytes, { contentType: 'video/mp4', upsert: false });

            if (storageError) throw storageError;

            // Update row with video path
            await supabase
                .from('sos_alerts')
                .update({ video_path: fileName, status: 'resolved' })
                .eq('id', alertId);

            setStatusText('EVIDENCE SECURED ✓');
            setTimeout(() => setStatusText('System Ready'), 3000);
        } catch (error: any) {
            console.error('[HX-12] uploadEvidence error:', error);
            setStatusText('Sync Failed');
            Alert.alert('Evidence Error', error?.message ?? 'Upload failed.');
        } finally {
            setActiveAlertId(null);
        }
    };

    // ─── UI ───────────────────────────────────────────────────────────────────
    return (
        <View style={styles.container}>
            {/* STEALTH CAMERA */}
            {cameraPermission?.granted && micPermission?.granted && (
                <CameraView
                    ref={cameraRef}
                    style={StyleSheet.absoluteFill}
                    facing="back"
                    mode="video"
                    videoQuality="480p"
                />
            )}

            {/* OVERLAY */}
            <View style={styles.overlay}>

                {/* HEADER */}
                <View style={styles.header}>
                    <Text style={styles.appTitle}>HX-12 DEMO</Text>
                    <View style={[styles.dot, { backgroundColor: isSOSActive ? '#FF0000' : '#00FF00' }]} />
                    <Text style={styles.statusLabel}>{statusText}</Text>
                </View>

                {/* SOS BUTTON */}
                <View style={styles.center}>
                    <Animated.View style={{ transform: [{ scale: pulseAnim }] }}>
                        <Pressable
                            onPress={isSOSActive ? stopSOS : startSOS}
                            style={[styles.mainButton, isSOSActive ? styles.stopBtn : styles.sosBtn]}
                        >
                            <Text style={styles.btnText}>{isSOSActive ? '⏹ STOP' : '🚨 SOS'}</Text>
                        </Pressable>
                    </Animated.View>
                    <Text style={styles.hint}>
                        {isSOSActive
                            ? 'ALERT BROADCASTING\nTAP STOP TO SYNC EVIDENCE'
                            : 'PRESS FOR INSTANT\nNEIGHBORHOOD BROADCAST'}
                    </Text>
                </View>

                {/* DIAGNOSTICS PANEL */}
                <View style={styles.diagPanel}>
                    <Pressable
                        style={[styles.diagBtn, diagRunning && styles.diagBtnRunning]}
                        onPress={runDiagnostics}
                        disabled={diagRunning}
                    >
                        <Text style={styles.diagBtnText}>
                            {diagRunning ? '⏳ RUNNING TESTS...' : '🔬 RUN DIAGNOSTICS'}
                        </Text>
                    </Pressable>

                    {diagLogs.length > 0 && (
                        <ScrollView style={styles.logBox} nestedScrollEnabled>
                            {diagLogs.map((entry, i) => (
                                <Text
                                    key={i}
                                    style={[styles.logLine, { color: entry.ok ? '#00FF00' : '#FF4444' }]}
                                >
                                    {entry.ts} {entry.msg}
                                </Text>
                            ))}
                        </ScrollView>
                    )}
                </View>

            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#000' },
    overlay: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.88)',
        paddingHorizontal: 24,
        paddingVertical: 50,
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    header: { alignItems: 'center' },
    appTitle: { color: '#fff', fontSize: 20, fontWeight: '900', letterSpacing: 8 },
    dot: { width: 10, height: 10, borderRadius: 5, marginTop: 18, marginBottom: 4 },
    statusLabel: {
        color: '#666',
        fontSize: 11,
        fontWeight: 'bold',
        textTransform: 'uppercase',
        letterSpacing: 2,
    },
    center: { alignItems: 'center' },
    mainButton: {
        width: 200,
        height: 200,
        borderRadius: 100,
        justifyContent: 'center',
        alignItems: 'center',
        borderWidth: 8,
        elevation: 25,
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0.4,
        shadowRadius: 24,
    },
    sosBtn: {
        backgroundColor: '#CC0000',
        borderColor: 'rgba(255,0,0,0.15)',
        shadowColor: '#FF0000',
    },
    stopBtn: {
        backgroundColor: '#1a1a1a',
        borderColor: '#444',
        shadowColor: '#000',
    },
    btnText: { color: '#fff', fontSize: 38, fontWeight: '900', letterSpacing: 2 },
    hint: {
        color: '#444',
        fontSize: 10,
        textAlign: 'center',
        marginTop: 24,
        lineHeight: 18,
        fontWeight: '700',
        letterSpacing: 1.5,
    },
    // Diagnostics
    diagPanel: { width: '100%', alignItems: 'center', gap: 8 },
    diagBtn: {
        borderWidth: 1,
        borderColor: '#00BFFF',
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: 6,
    },
    diagBtnRunning: { borderColor: '#555' },
    diagBtnText: { color: '#00BFFF', fontSize: 11, fontWeight: '900', letterSpacing: 1.5 },
    logBox: {
        width: '100%',
        maxHeight: 140,
        backgroundColor: '#0a0a0a',
        borderRadius: 6,
        padding: 8,
        borderWidth: 1,
        borderColor: '#222',
    },
    logLine: { fontFamily: 'monospace', fontSize: 9, lineHeight: 14 },
});
