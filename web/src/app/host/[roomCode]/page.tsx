'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, QrCode, Radio, Settings } from 'lucide-react';
import { BandBoxMixer } from '@/components/BandBoxMixer';
import { StagePlayer, type StagePlayerHandle } from '@/components/StagePlayer';
import { QueuePanel } from '@/components/QueuePanel';
import { AddSongDialog } from '@/components/AddSongDialog';
import { QrShareDialog } from '@/components/QrShareDialog';
import { SettingsDialog } from '@/components/SettingsDialog';
import { StemMixerEngine, type StemMeterSnapshot } from '@/lib/audio/stem-mixer-engine';
import { karaokeCache, type CacheStats } from '@/lib/cache/indexeddb-cache';
import { detectTabletWebGpuCapability, type TabletCapabilityReport } from '@/lib/ai/tablet-capability';
import { GoogleDriveGasAdapter } from '@/lib/storage/drive-client';
import { getSupabaseBrowserClient } from '@/lib/data/supabase-client';
import {
  DEFAULT_ROOM_SETTINGS,
  STEM_NAMES,
  type AudioFormat,
  type QueueItem,
  type QueueMode,
  type RoomRecord,
  type RoomSettings,
  type SongRecord,
  type StemName,
  type SyncedLine,
  type WorkerHealthStatus,
} from '@/lib/types';

interface QueueApiPayload {
  room: RoomRecord;
  playing: QueueItem | null;
  queued: QueueItem[];
  wishlistCount: number;
  wishlist: QueueItem[];
}

export default function HostStagePage() {
  const params = useParams<{ roomCode: string }>();
  const roomCode = (params.roomCode || 'DEMO01').toUpperCase();

  const engineRef = useRef<StemMixerEngine | null>(null);
  const stageRef = useRef<StagePlayerHandle | null>(null);
  const preloadingKeysRef = useRef<Set<string>>(new Set());
  const activeSongKeyRef = useRef<string | null>(null);

  const [hostToken, setHostToken] = useState<string>('');
  const [room, setRoom] = useState<RoomRecord | null>(null);
  const [playing, setPlaying] = useState<QueueItem | null>(null);
  const [queued, setQueued] = useState<QueueItem[]>([]);
  const [wishlistCount, setWishlistCount] = useState(0);
  const [wishlist, setWishlist] = useState<QueueItem[]>([]);

  // Active stage display state (can be driven by queue item OR instant demo / local file)
  const [stageTitle, setStageTitle] = useState('BandBox Karaoke Stage');
  const [stageArtist, setStageArtist] = useState('');
  const [stageYoutubeId, setStageYoutubeId] = useState<string | null>(null);
  const [stageMode, setStageMode] = useState<QueueMode>('stem_ai');
  const [stageLyrics, setStageLyrics] = useState<SyncedLine[]>([]);
  const [syncOffsetMs, setSyncOffsetMs] = useState(0);
  const [mvIntroEndSec, setMvIntroEndSec] = useState(0);
  const [activeCanonicalKey, setActiveCanonicalKey] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Mixer UI state synced from StemMixerEngine
  const [engineLoaded, setEngineLoaded] = useState(false);
  const [engineBackend, setEngineBackend] = useState('idle');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [levels, setLevels] = useState({ vocals: 100, guitar: 100, drums: 100, others: 100 });
  const [muted, setMuted] = useState({ vocals: false, guitar: false, drums: false, others: false });
  const [solo, setSolo] = useState({ vocals: false, guitar: false, drums: false, others: false });
  const [meters, setMeters] = useState<StemMeterSnapshot>({ vocals: 0, guitar: 0, drums: 0, others: 0 });
  const [masterVolume, setMasterVolume] = useState(90);
  const [pitchSemitones, setPitchSemitones] = useState(0);
  const [tempoRate, setTempoRate] = useState(1.0);
  const [lockDrumsPitch, setLockDrumsPitch] = useState(true);

  // Modals & diagnostics
  const [addOpen, setAddOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workerStatus, setWorkerStatus] = useState<WorkerHealthStatus | null>(null);
  const [tabletCapability, setTabletCapability] = useState<TabletCapabilityReport | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats>({ songCount: 0, totalBytes: 0, entries: [] });
  const [cachedKeys, setCachedKeys] = useState<Set<string>>(new Set());

  const showToast = useCallback((msg: string) => {
    setStatusBanner(msg);
    setTimeout(() => {
      setStatusBanner((cur) => (cur === msg ? null : cur));
    }, 3500);
  }, []);

  const refreshCacheStats = useCallback(async () => {
    const stats = await karaokeCache.getStats();
    setCacheStats(stats);
    setCachedKeys(new Set(stats.entries.map((e) => e.canonicalKey)));
  }, []);

  const refreshWorkerStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/worker/status');
      if (res.ok) setWorkerStatus((await res.json()) as WorkerHealthStatus);
    } catch {
      // ignore
    }
  }, []);

  const syncEngineSnapshot = useCallback(() => {
    const eng = engineRef.current;
    if (!eng) return;
    const st = eng.getState();
    setEngineLoaded(st.loaded);
    setEngineBackend(st.engineBackend);
    setIsPlaying(st.isPlaying);
    setDurationSec(st.durationSec);
    setCurrentTimeSec(st.currentTimeSec);
    setLevels(st.levels);
    setMuted(st.muted);
    setSolo(st.solo);
    setMasterVolume(st.masterVolume);
    setPitchSemitones(st.pitchSemitones);
    setTempoRate(st.tempoRate);
    setLockDrumsPitch(st.lockDrumsPitch);
  }, []);

  // Initialize room & host token (auto-creates room in local dev if visited directly)
  useEffect(() => {
    let active = true;
    const init = async () => {
      const storedToken = localStorage.getItem(`bandbox_host_token_${roomCode}`) || '';
      const checkRes = await fetch(`/api/rooms?code=${encodeURIComponent(roomCode)}`);
      if (!checkRes.ok) {
        const createRes = await fetch('/api/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: roomCode, name: `BandBox ${roomCode}` }),
        });
        if (createRes.ok) {
          const created = (await createRes.json()) as { room: RoomRecord; hostToken: string };
          if (!active) return;
          localStorage.setItem(`bandbox_host_token_${roomCode}`, created.hostToken);
          setHostToken(created.hostToken);
          setRoom(created.room);
          return;
        }
      }
      if (!active) return;
      setHostToken(storedToken);
    };
    void init();
    void detectTabletWebGpuCapability().then((r) => active && setTabletCapability(r));
    void refreshWorkerStatus();
    void refreshCacheStats();
    return () => {
      active = false;
    };
  }, [roomCode, refreshCacheStats, refreshWorkerStatus]);

  const fetchHostQueue = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(roomCode)}/queue?role=host`,
        {
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      if (!res.ok) return;
      const data = (await res.json()) as QueueApiPayload;
      setRoom(data.room);
      setPlaying(data.playing);
      setQueued(data.queued);
      setWishlistCount(data.wishlistCount);
      setWishlist(data.wishlist);
    } catch {
      // ignore transient network errors
    }
  }, [roomCode, hostToken]);

  const handleSkipNext = useCallback(async () => {
    await engineRef.current?.pause();
    syncEngineSnapshot();
    await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'skip', hostToken }),
    });
    await fetchHostQueue();
  }, [roomCode, hostToken, fetchHostQueue, syncEngineSnapshot]);

  // Initialize StemMixerEngine once on client
  useEffect(() => {
    const engine = new StemMixerEngine();
    engineRef.current = engine;
    engine.onEnded(() => {
      syncEngineSnapshot();
      void handleSkipNext();
    });
    return () => {
      void engine.dispose();
      engineRef.current = null;
    };
  }, [handleSkipNext, syncEngineSnapshot]);

  // Host Realtime subscription (1 connection on Host Tablet!) + dev fallback poll
  useEffect(() => {
    void fetchHostQueue();

    const sb = getSupabaseBrowserClient();
    let unsubscribe: (() => void) | null = null;
    if (sb) {
      const channel = sb
        .channel(`host_room_${roomCode}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'queue_items' }, () => {
          void fetchHostQueue();
        })
        .on('postgres_changes', { event: '*', schema: 'public', table: 'songs_cache' }, () => {
          void fetchHostQueue();
        })
        .subscribe();
      unsubscribe = () => {
        void sb.removeChannel(channel);
      };
    }

    const fallbackTimer = setInterval(() => {
      void fetchHostQueue();
    }, sb ? 15000 : 3500);

    return () => {
      clearInterval(fallbackTimer);
      unsubscribe?.();
    };
  }, [roomCode, fetchHostQueue]);

  // Silent Background Preloader: downloads Top 3 ready songs from Google Drive into IndexedDB
  useEffect(() => {
    if (!hostToken || !room) return;
    const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
    const top3 = queued.slice(0, 3);

    for (const item of top3) {
      const song = item.song as SongRecord;
      if (
        item.mode !== 'stem_ai' ||
        song.status !== 'ready' ||
        !song.driveFiles?.vocals?.fileId ||
        cachedKeys.has(song.canonicalKey) ||
        preloadingKeysRef.current.has(song.canonicalKey)
      ) {
        continue;
      }

      preloadingKeysRef.current.add(song.canonicalKey);
      void (async () => {
        try {
          const blobs = {} as Record<StemName, Blob>;
          for (const stem of STEM_NAMES) {
            const fileMeta = song.driveFiles[stem];
            if (!fileMeta?.fileId) return;
            blobs[stem] = await adapter.downloadStem(fileMeta.fileId, hostToken);
          }
          await karaokeCache.put(
            {
              canonicalKey: song.canonicalKey,
              title: song.title,
              artist: song.artist,
              audioFormat: song.audioFormat,
              durationSec: song.durationSec,
              stems: blobs,
              lyricsSynced: song.lyricsSynced || [],
            },
            room.settings.indexedDbQuotaMb
          );
          await refreshCacheStats();
          showToast(`แคช "${song.title}" ลง IndexedDB พร้อมร้องแล้ว`);
        } catch {
          // Will retry on play if Drive token/config not set
        } finally {
          preloadingKeysRef.current.delete(song.canonicalKey);
        }
      })();
    }
  }, [queued, hostToken, room, roomCode, cachedKeys, refreshCacheStats, showToast]);

  // Load currently playing queue item onto the Stage + Mixer
  useEffect(() => {
    if (!playing) return;
    const song = playing.song as SongRecord;
    const key = `${playing.id}:${song.status}:${song.audioFormat}`;
    if (activeSongKeyRef.current === key) return;
    activeSongKeyRef.current = key;

    setStageTitle(song.title);
    setStageArtist(song.artist);
    setStageYoutubeId(song.youtubeId);
    setStageMode(playing.mode);
    setStageLyrics(song.lyricsSynced || []);
    setActiveCanonicalKey(song.canonicalKey);
    setMvIntroEndSec(0);
    setCurrentTimeSec(0);
    setDurationSec(song.durationSec || 0);
    setIsPlaying(false);
    setEngineLoaded(false);
    void engineRef.current?.pause();

    // Restore saved per-song lyrics offset if the user previously calibrated this exact MV
    const savedOffsetRaw =
      typeof window !== 'undefined'
        ? localStorage.getItem(`bandbox_lyrics_offset_${song.canonicalKey}`)
        : null;
    const hasSavedOffset = savedOffsetRaw !== null && Number.isFinite(Number(savedOffsetRaw));
    setSyncOffsetMs(hasSavedOffset ? Number(savedOffsetRaw) : 0);

    if (playing.mode === 'karaoke_direct') {
      void engineRef.current?.pause();
      syncEngineSnapshot();
      showToast(`โหมด Direct Karaoke: "${song.title}" (ข้าม Stem AI)`);
      return;
    }

    // Fetch LRCLIB synced lyrics + SponsorBlock MV story-intro timing
    if (!song.lyricsSynced || song.lyricsSynced.length === 0) {
      const ytQuery = song.youtubeId ? `&youtubeId=${encodeURIComponent(song.youtubeId)}` : '';
      void fetch(
        `/api/lyrics?title=${encodeURIComponent(song.title)}&artist=${encodeURIComponent(song.artist)}${ytQuery}`
      )
        .then((r) => r.json())
        .then(
          (data: {
            lines?: SyncedLine[];
            mvIntroEndSec?: number;
            suggestedOffsetMs?: number;
          }) => {
            if (data.lines && data.lines.length > 0) setStageLyrics(data.lines);
            if (data.mvIntroEndSec && data.mvIntroEndSec > 3) {
              setMvIntroEndSec(data.mvIntroEndSec);
              if (!hasSavedOffset && typeof data.suggestedOffsetMs === 'number') {
                setSyncOffsetMs(data.suggestedOffsetMs);
                const mins = Math.floor(data.mvIntroEndSec / 60);
                const secs = Math.floor(data.mvIntroEndSec % 60);
                showToast(
                  `ตรวจพบช่วงเกริ่นนำ MV (${mins}:${String(secs).padStart(2, '0')}) — ซิงค์เนื้อเพลงให้อัตโนมัติแล้ว!`
                );
              }
            }
          }
        )
        .catch(() => {});
    }

    // Try IndexedDB first, then Google Drive if ready
    void (async () => {
      const cached = await karaokeCache.get(song.canonicalKey);
      if (cached && engineRef.current) {
        await engineRef.current.loadBlobs(cached.stems);
        if (cached.lyricsSynced.length > 0) setStageLyrics(cached.lyricsSynced);
        await engineRef.current.play();
        syncEngineSnapshot();
        showToast(`เปิดจาก IndexedDB ทันที (${cached.audioFormat.toUpperCase()})`);
        return;
      }

      if (song.status === 'ready' && song.driveFiles?.vocals?.fileId && hostToken && engineRef.current) {
        showToast(`กำลังโหลด 4 แทร็ก (${song.audioFormat.toUpperCase()}) จาก Google Drive...`);
        try {
          const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
          const blobs = {} as Record<StemName, Blob>;
          for (const stem of STEM_NAMES) {
            blobs[stem] = await adapter.downloadStem(song.driveFiles[stem]!.fileId, hostToken);
          }
          await karaokeCache.put(
            {
              canonicalKey: song.canonicalKey,
              title: song.title,
              artist: song.artist,
              audioFormat: song.audioFormat,
              durationSec: song.durationSec,
              stems: blobs,
              lyricsSynced: song.lyricsSynced || [],
            },
            room?.settings.indexedDbQuotaMb ?? 5120
          );
          await refreshCacheStats();
          await engineRef.current.loadBlobs(blobs);
          await engineRef.current.play();
          syncEngineSnapshot();
        } catch (err) {
          showToast(err instanceof Error ? err.message : 'โหลดไฟล์จาก Drive ไม่สำเร็จ');
        }
      }
    })();
  }, [playing, hostToken, roomCode, room, refreshCacheStats, showToast, syncEngineSnapshot]);

  // Smooth 60fps animation frame for playback clock & live VU meters
  useEffect(() => {
    let rafId = 0;
    const tick = () => {
      const eng = engineRef.current;
      if (eng && eng.getState().isPlaying) {
        setCurrentTimeSec(eng.getCurrentTime());
        setMeters(eng.getMeterLevels());
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const handleUpdateSettings = async (patch: Partial<RoomSettings>) => {
    setRoom((prev) =>
      prev ? { ...prev, settings: { ...prev.settings, ...patch } } : prev
    );
    await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostToken, settings: patch }),
    });
  };

  const handleQueueAction = async (
    action: 'play_next' | 'move_up' | 'move_down' | 'set_playing' | 'remove' | 'reprocess_format',
    queueItemId: string
  ) => {
    await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        queueItemId,
        hostToken,
        audioFormat: room?.settings.audioFormat,
        replaceExisting: room?.settings.replaceExistingFormat ?? true,
      }),
    });
    if (action === 'remove') {
      showToast('ย้ายออกจากคิวไป Lane 2 แล้ว (คอมที่บ้านจะแอบแยกเก็บเผื่อเรียกใหม่)');
    }
    await fetchHostQueue();
  };

  const settings = room?.settings ?? DEFAULT_ROOM_SETTINGS;

  return (
    <div className="mx-auto flex min-h-screen max-w-[1540px] flex-col gap-4 p-3 sm:p-5">
      {/* Top Studio Header Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#131722]/90 px-4 py-3 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="rounded-xl border border-white/10 bg-white/5 p-2 text-slate-300 hover:bg-white/10 hover:text-white"
            aria-label="กลับหน้าหลัก"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div>
            <div className="flex items-center gap-2">
              <Radio className="h-4 w-4 text-[#ff5a1f]" />
              <h1 className="font-display text-base font-bold text-white sm:text-lg">
                {room?.name || `BandBox ${roomCode}`}
              </h1>
              <span className="rounded-md bg-[#ff5a1f]/20 px-2 py-0.5 font-mono-tech text-xs font-bold tracking-wider text-[#ff8c3a]">
                ROOM: {roomCode}
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              Host Tablet Console • IndexedDB แคชแล้ว {cacheStats.songCount} เพลง • ค่าเริ่มต้น:{' '}
              {settings.audioFormat.toUpperCase()}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setQrOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/35 bg-cyan-500/15 px-3.5 py-2 text-xs font-bold text-cyan-200 hover:bg-cyan-500/25"
          >
            <QrCode className="h-4 w-4" />
            QR ให้เพื่อนเข้าคิว
          </button>
          <button
            type="button"
            onClick={() => {
              void refreshWorkerStatus();
              void refreshCacheStats();
              setSettingsOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-white/10"
          >
            <Settings className="h-4 w-4" />
            ตั้งค่า ({settings.audioFormat.toUpperCase()})
          </button>
        </div>
      </header>

      {/* Main Responsive Stage + Mixer + Queue Layout */}
      <div className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left: MV Stage + JBL BandBox Trio 4-Stem Mixer */}
        <div className="flex flex-col gap-4 lg:col-span-8">
          <StagePlayer
            ref={stageRef}
            title={stageTitle}
            artist={stageArtist}
            youtubeId={stageYoutubeId}
            mode={stageMode}
            isPlaying={isPlaying}
            hasAudioLoaded={engineLoaded}
            currentTimeSec={currentTimeSec}
            durationSec={durationSec}
            tempoRate={tempoRate}
            lyrics={stageLyrics}
            syncOffsetMs={syncOffsetMs}
            mvIntroEndSec={mvIntroEndSec}
            statusBanner={statusBanner}
            onPlayPause={() => {
              if (engineLoaded && stageMode === 'stem_ai') {
                const eng = engineRef.current;
                if (!eng) return;
                void (isPlaying ? eng.pause() : eng.play()).then(syncEngineSnapshot);
              } else if (stageYoutubeId) {
                if (isPlaying) {
                  stageRef.current?.ytPause();
                  setIsPlaying(false);
                } else {
                  stageRef.current?.ytPlay();
                  setIsPlaying(true);
                }
              }
            }}
            onSeek={(sec) => {
              setCurrentTimeSec(sec);
              if (engineLoaded && stageMode === 'stem_ai') {
                void engineRef.current?.seek(sec).then(syncEngineSnapshot);
              }
              if (stageYoutubeId) {
                stageRef.current?.ytSeek(sec);
              }
            }}
            onSkipMvIntro={() => {
              if (mvIntroEndSec > 0) {
                setCurrentTimeSec(mvIntroEndSec);
                if (engineLoaded && stageMode === 'stem_ai') {
                  void engineRef.current?.seek(mvIntroEndSec).then(syncEngineSnapshot);
                }
                if (stageYoutubeId) {
                  stageRef.current?.ytSeek(mvIntroEndSec);
                }
              }
            }}
            onYoutubeClockTick={(tick) => {
              if (!engineLoaded || stageMode === 'karaoke_direct') {
                setCurrentTimeSec(tick.currentTimeSec);
                if (tick.durationSec > 0) setDurationSec(tick.durationSec);
                setIsPlaying(tick.isPlaying);
              }
            }}
            onYoutubeEnded={() => void handleSkipNext()}
            onSkipNext={() => void handleSkipNext()}
            onAdjustSyncOffset={(delta) =>
              setSyncOffsetMs((prev) => {
                const next = prev + delta;
                if (activeCanonicalKey) {
                  localStorage.setItem(`bandbox_lyrics_offset_${activeCanonicalKey}`, String(next));
                }
                return next;
              })
            }
            onResetSyncOffset={() => {
              setSyncOffsetMs(0);
              if (activeCanonicalKey) {
                localStorage.removeItem(`bandbox_lyrics_offset_${activeCanonicalKey}`);
              }
            }}
            onSyncFirstLineHere={() => {
              if (stageLyrics.length === 0) return;
              const next = Math.round((stageLyrics[0].start - currentTimeSec) * 1000);
              setSyncOffsetMs(next);
              if (activeCanonicalKey) {
                localStorage.setItem(`bandbox_lyrics_offset_${activeCanonicalKey}`, String(next));
              }
              showToast(
                `ซิงค์ท่อนแรกตรงนี้แล้ว (${(next / 1000).toFixed(1)}s) และบันทึกไว้ให้เพลงนี้!`
              );
            }}
          />

          <BandBoxMixer
            levels={levels}
            muted={muted}
            solo={solo}
            meters={meters}
            masterVolume={masterVolume}
            pitchSemitones={pitchSemitones}
            tempoRate={tempoRate}
            lockDrumsPitch={lockDrumsPitch}
            audioFormat={settings.audioFormat}
            engineBackend={engineBackend}
            disabled={stageMode === 'karaoke_direct'}
            onLevelChange={(stem, val) => {
              engineRef.current?.setStemLevel(stem, val);
              setLevels((prev) => ({ ...prev, [stem]: val }));
            }}
            onToggleMute={(stem) => {
              engineRef.current?.toggleMute(stem);
              syncEngineSnapshot();
            }}
            onToggleSolo={(stem) => {
              engineRef.current?.toggleSolo(stem);
              syncEngineSnapshot();
            }}
            onMasterVolumeChange={(val) => {
              engineRef.current?.setMasterVolume(val);
              setMasterVolume(val);
            }}
            onPitchChange={(semi) => {
              setPitchSemitones(semi);
              void engineRef.current?.setPitch(semi);
            }}
            onTempoChange={(rate) => {
              setTempoRate(rate);
              void engineRef.current?.setTempo(rate);
            }}
            onToggleLockDrumsPitch={() => {
              const next = !lockDrumsPitch;
              setLockDrumsPitch(next);
              void engineRef.current?.setLockDrumsPitch(next);
            }}
            onResetAll={() => {
              void engineRef.current?.resetAll().then(syncEngineSnapshot);
            }}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </div>

        {/* Right: 2-Lane Queue Panel */}
        <div className="lg:col-span-4">
          <QueuePanel
            playing={playing}
            queued={queued}
            wishlistCount={wishlistCount}
            wishlist={wishlist}
            cachedKeys={cachedKeys}
            roomAudioFormat={settings.audioFormat}
            onAddSongClick={() => setAddOpen(true)}
            onPlayItem={(id) => void handleQueueAction('set_playing', id)}
            onPlayNext={(id) => void handleQueueAction('play_next', id)}
            onMove={(id, dir) => void handleQueueAction(dir, id)}
            onRemove={(id) => void handleQueueAction('remove', id)}
            onReprocessFormat={(id) => void handleQueueAction('reprocess_format', id)}
          />
        </div>
      </div>

      {/* Native <dialog> Modals */}
      <AddSongDialog
        open={addOpen}
        defaultAudioFormat={settings.audioFormat}
        defaultReplaceExisting={settings.replaceExistingFormat}
        onClose={() => setAddOpen(false)}
        onSubmitSong={async (payload) => {
          const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...payload, hostToken }),
          });
          if (!res.ok) {
            const err = (await res.json().catch(() => ({}))) as { error?: string };
            throw new Error(err.error || 'เพิ่มเพลงไม่สำเร็จ');
          }
          const added = (await res.json()) as {
            deduplicatedCacheHit?: boolean;
            enqueuedLane?: 1 | 2 | null;
          };
          showToast(
            added.deduplicatedCacheHit
              ? 'เจอเพลงในคลังแล้ว — ข้ามการประมวลผล AI!'
              : added.enqueuedLane === 1
                ? 'ส่งเข้า Lane 1 ด่วนแล้ว'
                : 'เพิ่มเข้าคิวเรียบร้อย'
          );
          await fetchHostQueue();
        }}
      />

      <QrShareDialog
        open={qrOpen}
        roomCode={roomCode}
        allowGuestReorder={settings.allowGuestReorder}
        onToggleGuestReorder={(allowed) => void handleUpdateSettings({ allowGuestReorder: allowed })}
        onClose={() => setQrOpen(false)}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        workerStatus={workerStatus}
        tabletCapability={tabletCapability}
        cacheStats={cacheStats}
        onUpdateSettings={(patch) => void handleUpdateSettings(patch)}
        onClearCache={() => {
          void karaokeCache.clearAll().then(async () => {
            await refreshCacheStats();
            showToast('ล้างแคช IndexedDB เรียบร้อย');
          });
        }}
        onRefreshWorkerStatus={() => void refreshWorkerStatus()}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
