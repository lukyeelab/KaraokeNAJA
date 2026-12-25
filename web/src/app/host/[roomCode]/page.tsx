'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, QrCode, Radio, Search, Settings, Sparkles } from 'lucide-react';
import { BandBoxMixer } from '@/components/BandBoxMixer';
import { StagePlayer, type StagePlayerHandle } from '@/components/StagePlayer';
import { PlayerControlBar } from '@/components/PlayerControlBar';
import { QueuePanel } from '@/components/QueuePanel';
import { AddSongDialog } from '@/components/AddSongDialog';
import { QrShareDialog } from '@/components/QrShareDialog';
import { SettingsDialog } from '@/components/SettingsDialog';
import { VoiceCloneDialog } from '@/components/VoiceCloneDialog';
import { StemMixerEngine, type StemMeterSnapshot } from '@/lib/audio/stem-mixer-engine';
import { karaokeCache, type CacheStats } from '@/lib/cache/indexeddb-cache';
import { detectTabletWebGpuCapability, type TabletCapabilityReport } from '@/lib/ai/tablet-capability';
import { GoogleDriveGasAdapter } from '@/lib/storage/drive-client';
import { getSupabaseBrowserClient } from '@/lib/data/supabase-client';
import {
  DEFAULT_ROOM_SETTINGS,
  STEM_NAMES,
  type AudioFormat,
  type LyricsAlignmentMode,
  type MixerFlags,
  type MixerLevels,
  type QueueItem,
  type QueueMode,
  type RoomRecord,
  type RoomSettings,
  type SongRecord,
  type StemName,
  type SyncedLine,
  type VoiceCoverFile,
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
  const activeQueueItemIdRef = useRef<string | null>(null);
  const loadedStemsKeyRef = useRef<string | null>(null);
  const appliedWorkerLyricsRef = useRef<string | null>(null);
  const fetchedSubtitlesKeyRef = useRef<string | null>(null);
  const syncSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoDispatchedSongIdsRef = useRef<Set<string>>(new Set());
  const originalVocalsBlobRef = useRef<Blob | null>(null);
  const voiceVocalBlobsRef = useRef<Map<string, Blob>>(new Map());
  const currentTimeSecRef = useRef(0);
  const isPlayingRef = useRef(false);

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
  const [lyricsAlignedByWorker, setLyricsAlignedByWorker] = useState(false);
  const [lyricsMode, setLyricsMode] = useState<LyricsAlignmentMode | null>(null);
  const [showLyricsOverlay, setShowLyricsOverlay] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isRealigningLyrics, setIsRealigningLyrics] = useState(false);
  const [syncSavedToCloud, setSyncSavedToCloud] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [isLoadingStems, setIsLoadingStems] = useState(false);
  const [isDispatchingAi, setIsDispatchingAi] = useState(false);
  const [audioUnlockNeeded, setAudioUnlockNeeded] = useState(false);

  // Mixer UI state synced from StemMixerEngine (4 core stems + independent 5th AI Vocals track)
  const [engineLoaded, setEngineLoaded] = useState(false);
  const [hasAiVocalLoaded, setHasAiVocalLoaded] = useState(false);
  const [engineBackend, setEngineBackend] = useState('idle');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [levels, setLevels] = useState<MixerLevels>({
    vocals: 100,
    ai_vocals: 0,
    guitar: 100,
    drums: 100,
    others: 100,
  });
  const [muted, setMuted] = useState<MixerFlags>({
    vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  });
  const [solo, setSolo] = useState<MixerFlags>({
    vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  });
  const [meters, setMeters] = useState<StemMeterSnapshot>({
    vocals: 0,
    ai_vocals: 0,
    guitar: 0,
    drums: 0,
    others: 0,
  });
  const [masterVolume, setMasterVolume] = useState(90);
  const [pitchSemitones, setPitchSemitones] = useState(0);
  const [tempoRate, setTempoRate] = useState(1.0);
  const [lockDrumsPitch, setLockDrumsPitch] = useState(true);

  // Modals & diagnostics
  const [addOpen, setAddOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [activeVoiceId, setActiveVoiceId] = useState<string | null>(null);
  const [isSwappingVoice, setIsSwappingVoice] = useState(false);
  const [localhostUpgradeUrl, setLocalhostUpgradeUrl] = useState<string | null>(null);
  const [workerStatus, setWorkerStatus] = useState<WorkerHealthStatus | null>(null);
  const [tabletCapability, setTabletCapability] = useState<TabletCapabilityReport | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats>({ songCount: 0, totalBytes: 0, entries: [] });
  const [cachedKeys, setCachedKeys] = useState<Set<string>>(new Set());

  currentTimeSecRef.current = currentTimeSec;
  isPlayingRef.current = isPlaying;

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
    setHasAiVocalLoaded(st.hasAiVocalLoaded);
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

  // Initialize room & host token (supports #ht=<token> handoff from LAN IP -> localhost, auto-creates room if missing)
  useEffect(() => {
    let active = true;
    const init = async () => {
      let storedToken = localStorage.getItem(`bandbox_host_token_${roomCode}`) || '';
      if (typeof window !== 'undefined' && window.location.hash.length > 1) {
        const hashParams = new URLSearchParams(window.location.hash.slice(1));
        const hashToken = hashParams.get('ht');
        if (hashToken) {
          storedToken = hashToken;
          localStorage.setItem(`bandbox_host_token_${roomCode}`, hashToken);
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        }
      }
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
    const workerTimer = setInterval(() => {
      void refreshWorkerStatus();
    }, 10000);
    return () => {
      active = false;
      clearInterval(workerTimer);
    };
  }, [roomCode, refreshCacheStats, refreshWorkerStatus]);

  // Offer 1-click upgrade from plain HTTP LAN IP -> http://localhost:3000 (unlocks Mic + AudioWorklet while keeping hostToken)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const host = window.location.hostname;
    if (!window.isSecureContext && host !== 'localhost' && host !== '127.0.0.1') {
      const port = window.location.port || '3000';
      const hash = hostToken ? `#ht=${encodeURIComponent(hostToken)}` : '';
      setLocalhostUpgradeUrl(`http://localhost:${port}${window.location.pathname}${hash}`);
    } else {
      setLocalhostUpgradeUrl(null);
    }
  }, [hostToken]);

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

  // Initialize StemMixerEngine once on client + unlock AudioContext on first user interaction
  useEffect(() => {
    const engine = new StemMixerEngine();
    engineRef.current = engine;
    engine.onEnded(() => {
      syncEngineSnapshot();
      void handleSkipNext();
    });

    const handleUserGesture = () => {
      void engine.unlockAudio();
    };
    window.addEventListener('pointerdown', handleUserGesture, { passive: true });
    window.addEventListener('keydown', handleUserGesture, { passive: true });

    return () => {
      window.removeEventListener('pointerdown', handleUserGesture);
      window.removeEventListener('keydown', handleUserGesture);
      void engine.dispose();
      engineRef.current = null;
    };
  }, [handleSkipNext, syncEngineSnapshot]);

  // Host Realtime subscription (1 connection on Host Tablet!) + smart polling while AI is processing
  const activePlayingSongStatus = playing?.mode === 'stem_ai' ? playing.song.status : null;
  const pollIntervalMs =
    activePlayingSongStatus === 'pending' ||
    activePlayingSongStatus === 'processing_lane1' ||
    activePlayingSongStatus === 'processing_lane2'
      ? 3000
      : 15000;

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
    }, sb ? pollIntervalMs : 3500);

    return () => {
      clearInterval(fallbackTimer);
      unsubscribe?.();
    };
  }, [roomCode, fetchHostQueue, pollIntervalMs]);

  const fetchSubtitlesForSong = useCallback(
    async (song: SongRecord): Promise<{ lines: SyncedLine[]; mode: LyricsAlignmentMode | null; updatedAt: string | null }> => {
      try {
        const res = await fetch(
          `/api/songs/${encodeURIComponent(song.id)}/subtitles?roomCode=${encodeURIComponent(roomCode)}`,
          {
            headers: hostToken ? { 'x-host-token': hostToken } : undefined,
          }
        );
        if (!res.ok) return { lines: [], mode: null, updatedAt: null };
        const data = (await res.json()) as {
          ok?: boolean;
          lines?: SyncedLine[];
          mode?: LyricsAlignmentMode | null;
          updatedAt?: string | null;
        };
        return {
          lines: Array.isArray(data.lines) ? data.lines : [],
          mode: data.mode ?? song.driveFiles?.subtitles?.mode ?? null,
          updatedAt: data.updatedAt ?? song.driveFiles?.subtitles?.updatedAt ?? null,
        };
      } catch {
        return { lines: [], mode: null, updatedAt: null };
      }
    },
    [roomCode, hostToken]
  );

  const persistSyncOffsetToCloud = useCallback(
    (songId: string, offsetMs: number) => {
      if (syncSaveTimerRef.current) clearTimeout(syncSaveTimerRef.current);
      setSyncSavedToCloud(false);
      syncSaveTimerRef.current = setTimeout(() => {
        void fetch(`/api/songs/${encodeURIComponent(songId)}/sync`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(hostToken ? { 'x-host-token': hostToken } : {}),
          },
          body: JSON.stringify({
            roomCode,
            hostToken,
            lyricsOffsetMs: offsetMs,
          }),
        })
          .then((r) => {
            if (r.ok) {
              setSyncSavedToCloud(true);
              setTimeout(() => setSyncSavedToCloud(false), 3000);
            }
          })
          .catch(() => {});
      }, 550);
    },
    [roomCode, hostToken]
  );

  const handleAiRealignLyrics = useCallback(async () => {
    const song = playing ? (playing.song as SongRecord) : null;
    if (!song || song.status !== 'ready') return;
    setIsRealigningLyrics(true);
    showToast('AI กำลังจับคลื่นเสียงร้องโหมดคอนเสิร์ต (~10–25 วินาที)...');
    try {
      const res = await fetch(`/api/songs/${encodeURIComponent(song.id)}/sync`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(hostToken ? { 'x-host-token': hostToken } : {}),
        },
        body: JSON.stringify({
          roomCode,
          hostToken,
          mode: 'concert',
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        lines?: number;
        mode?: LyricsAlignmentMode;
        subtitles?: { updatedAt?: string };
        lyrics_synced?: SyncedLine[];
        error?: string;
        detail?: string;
      };
      if (!res.ok || !data.ok) {
        showToast(data.error || data.detail || 'สั่ง AI จับซับคอนเสิร์ตไม่สำเร็จ');
        return;
      }
      const nextLines = Array.isArray(data.lyrics_synced) ? data.lyrics_synced : [];
      if (nextLines.length > 0) {
        setStageLyrics(nextLines);
        setLyricsAlignedByWorker(true);
        setLyricsMode(data.mode || 'concert');
        setSyncOffsetMs(0);
        localStorage.removeItem(`bandbox_lyrics_offset_${song.canonicalKey}_aligned`);
        await karaokeCache.updateLyrics(
          song.canonicalKey,
          nextLines,
          data.subtitles?.updatedAt
        );
      }
      await fetchHostQueue();
      showToast(
        `AI จับซับคอนเสิร์ตตรงกับเสียงร้องแล้ว (${data.lines ?? nextLines.length} ท่อน) และบันทึกขึ้น Drive + Supabase เรียบร้อย!`
      );
    } catch {
      showToast('เชื่อมต่อ AI Worker เพื่อจับซับไม่สำเร็จ');
    } finally {
      setIsRealigningLyrics(false);
    }
  }, [playing, roomCode, hostToken, fetchHostQueue, showToast]);

  // Silent Background Preloader: downloads Top 3 ready songs via authenticated proxy into IndexedDB
  useEffect(() => {
    if (!room) return;
    const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
    const top3 = queued.slice(0, 3);

    for (const item of top3) {
      const song = item.song as SongRecord;
      const hasStemsSource = Boolean(
        song.driveFiles?.vocals?.fileId ||
          song.driveFiles?.localCached ||
          song.driveFiles?.vocals?.localOnly
      );
      if (
        item.mode !== 'stem_ai' ||
        song.status !== 'ready' ||
        !hasStemsSource ||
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
            const fileMeta = song.driveFiles?.[stem];
            blobs[stem] = await adapter.downloadStemViaProxy(
              {
                canonicalKey: song.canonicalKey,
                format: song.audioFormat,
                stem,
                fileId: fileMeta?.fileId || undefined,
              },
              hostToken
            );
          }
          const sub = await fetchSubtitlesForSong(song);
          await karaokeCache.put(
            {
              canonicalKey: song.canonicalKey,
              title: song.title,
              artist: song.artist,
              audioFormat: song.audioFormat,
              durationSec: song.durationSec,
              stems: blobs,
              lyricsSynced: sub.lines.length > 0 ? sub.lines : song.lyricsSynced || [],
              lyricsUpdatedAt: sub.updatedAt ?? undefined,
            },
            room.settings.indexedDbQuotaMb
          );
          await refreshCacheStats();
          showToast(`แคช "${song.title}" ลง IndexedDB พร้อมร้องแล้ว`);
        } catch {
          // Will retry on play if worker/Drive temporarily unavailable
        } finally {
          preloadingKeysRef.current.delete(song.canonicalKey);
        }
      })();
    }
  }, [queued, hostToken, room, roomCode, cachedKeys, fetchSubtitlesForSong, refreshCacheStats, showToast]);

  const handleTriggerAiSeparation = useCallback(
    async (targetSong?: SongRecord) => {
      const song = targetSong ?? ((playing?.song as SongRecord | undefined) ?? null);
      if (!song || song.sourceType !== 'youtube') return;

      setIsDispatchingAi(true);
      try {
        const res = await fetch('/api/worker/dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            song_id: song.id,
            canonical_key: song.canonicalKey,
            source_url: song.sourceUrl,
            title: song.title,
            artist: song.artist,
            audio_format: room?.settings.audioFormat ?? song.audioFormat ?? 'flac',
            replace_existing: room?.settings.replaceExistingFormat ?? false,
            lane: 1,
          }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { note?: string; error?: string };
          showToast(err.note || err.error || 'ไม่สามารถส่งงานแยกเสียงไปยัง GPU Worker ได้');
          return;
        }
        const okData = (await res.json().catch(() => ({}))) as { note?: string };
        showToast(
          okData.note ||
            'ส่งเข้าการ์ดจอ GTX 1060 แยก 4 แทร็กแล้ว (~30–50 วิ เสร็จแล้วจะสลับให้อัตโนมัติ)'
        );
        await fetchHostQueue();
      } catch {
        showToast('เชื่อมต่อ GPU Worker ไม่สำเร็จ');
      } finally {
        setIsDispatchingAi(false);
      }
    },
    [playing, room, fetchHostQueue, showToast]
  );

  // 1) Track switch effect: ONLY resets timeline/engine when switching to a DIFFERENT queue item!
  useEffect(() => {
    if (!playing) {
      activeQueueItemIdRef.current = null;
      loadedStemsKeyRef.current = null;
      appliedWorkerLyricsRef.current = null;
      return;
    }
    if (activeQueueItemIdRef.current === playing.id) return;
    activeQueueItemIdRef.current = playing.id;
    loadedStemsKeyRef.current = null;
    appliedWorkerLyricsRef.current = null;
    fetchedSubtitlesKeyRef.current = null;
    originalVocalsBlobRef.current = null;
    voiceVocalBlobsRef.current.clear();
    setActiveVoiceId(null);

    const song = playing.song as SongRecord;
    const hasInlineLyrics = Boolean(song.lyricsSynced && song.lyricsSynced.length > 0);
    const hasServerSubtitles = Boolean(
      hasInlineLyrics ||
        song.driveFiles?.subtitles?.updatedAt ||
        (song.status === 'ready' && song.lyricsSource && song.lyricsSource !== 'none')
    );

    setStageTitle(song.title);
    setStageArtist(song.artist);
    setStageYoutubeId(song.youtubeId);
    setStageMode(playing.mode);
    setStageLyrics(hasInlineLyrics ? song.lyricsSynced : []);
    setLyricsAlignedByWorker(hasServerSubtitles);
    setLyricsMode(song.driveFiles?.subtitles?.mode ?? null);
    setSyncSavedToCloud(false);
    setActiveCanonicalKey(song.canonicalKey);
    const savedCcPref =
      typeof window !== 'undefined'
        ? localStorage.getItem(`bandbox_cc_${song.canonicalKey}`)
        : null;
    setShowLyricsOverlay(savedCcPref === 'off' ? false : true);
    setMvIntroEndSec(0);
    setCurrentTimeSec(0);
    setDurationSec(song.durationSec || 0);
    setIsPlaying(false);
    setEngineLoaded(false);
    setAudioUnlockNeeded(false);
    void engineRef.current?.unload().then(syncEngineSnapshot);

    const cloudOffset =
      typeof song.driveFiles?.lyricsOffsetMs === 'number' &&
      Number.isFinite(song.driveFiles.lyricsOffsetMs)
        ? song.driveFiles.lyricsOffsetMs
        : null;
    const offsetStorageKey = `bandbox_lyrics_offset_${song.canonicalKey}_${hasServerSubtitles ? 'aligned' : 'raw'}`;
    const savedOffsetRaw =
      typeof window !== 'undefined' ? localStorage.getItem(offsetStorageKey) : null;
    const hasSavedOffset =
      cloudOffset !== null || (savedOffsetRaw !== null && Number.isFinite(Number(savedOffsetRaw)));
    setSyncOffsetMs(
      cloudOffset !== null
        ? cloudOffset
        : savedOffsetRaw !== null && Number.isFinite(Number(savedOffsetRaw))
          ? Number(savedOffsetRaw)
          : 0
    );

    if (playing.mode === 'karaoke_direct') {
      showToast(`โหมด Direct Karaoke: "${song.title}" (ข้าม Stem AI)`);
      return;
    }

    // Fetch LRCLIB synced lyrics + SponsorBlock MV story-intro timing
    // (When worker already saved MV-aligned lyrics, only use mvIntroEndSec for the Skip Intro button — never double-shift!)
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
          if (activeQueueItemIdRef.current !== playing.id) return;
          if (data.mvIntroEndSec && data.mvIntroEndSec > 3) {
            setMvIntroEndSec(data.mvIntroEndSec);
          }
          if (!hasServerSubtitles) {
            if (data.lines && data.lines.length > 0) setStageLyrics(data.lines);
            if (
              data.mvIntroEndSec &&
              data.mvIntroEndSec > 3 &&
              !hasSavedOffset &&
              typeof data.suggestedOffsetMs === 'number'
            ) {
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
  }, [playing, showToast, syncEngineSnapshot]);

  // 2) Load worker-aligned subtitles cleanly (IndexedDB -> Home PC / Google Drive 5TB -> Supabase fallback = 0 Supabase Egress!)
  useEffect(() => {
    if (!playing || playing.mode !== 'stem_ai') return;
    const song = playing.song as SongRecord;
    const subUpdatedAt = song.driveFiles?.subtitles?.updatedAt || '';
    const subMode = song.driveFiles?.subtitles?.mode ?? null;
    const hasInlineLyrics = Boolean(song.lyricsSynced && song.lyricsSynced.length > 0);
    const shouldFetchRemote =
      hasInlineLyrics ||
      Boolean(subUpdatedAt) ||
      (song.status === 'ready' && song.lyricsSource && song.lyricsSource !== 'none');

    if (!shouldFetchRemote) return;
    const subKey = `${playing.id}:${song.id}:${song.status}:${song.lyricsSource}:${subUpdatedAt}:${subMode || ''}:${song.lyricsSynced?.length || 0}`;
    if (fetchedSubtitlesKeyRef.current === subKey) return;
    fetchedSubtitlesKeyRef.current = subKey;

    let cancelled = false;
    void (async () => {
      // Check IndexedDB first (zero network!)
      const cached = await karaokeCache.get(song.canonicalKey);
      if (
        !cancelled &&
        cached &&
        cached.lyricsSynced.length > 0 &&
        (!subUpdatedAt || cached.lyricsUpdatedAt === subUpdatedAt)
      ) {
        setStageLyrics(cached.lyricsSynced);
        setLyricsAlignedByWorker(true);
        if (subMode) setLyricsMode(subMode);
        return;
      }

      if (hasInlineLyrics) {
        if (cancelled) return;
        setStageLyrics(song.lyricsSynced);
        setLyricsAlignedByWorker(true);
        if (subMode) setLyricsMode(subMode);
        return;
      }

      const sub = await fetchSubtitlesForSong(song);
      if (cancelled || activeQueueItemIdRef.current !== playing.id) return;
      if (sub.lines.length > 0) {
        setStageLyrics(sub.lines);
        setLyricsAlignedByWorker(true);
        setLyricsMode(sub.mode);
        await karaokeCache.updateLyrics(song.canonicalKey, sub.lines, sub.updatedAt ?? undefined);
        const cloudOffset =
          typeof song.driveFiles?.lyricsOffsetMs === 'number'
            ? song.driveFiles.lyricsOffsetMs
            : null;
        if (cloudOffset !== null) {
          setSyncOffsetMs(cloudOffset);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [playing, fetchSubtitlesForSong]);

  // 3) Auto-dispatch currently playing pending stem_ai song if Home PC GPU worker is online
  useEffect(() => {
    if (!playing || playing.mode !== 'stem_ai') return;
    const song = playing.song as SongRecord;
    if (
      song.status === 'pending' &&
      song.sourceType === 'youtube' &&
      workerStatus?.homePc.online &&
      !autoDispatchedSongIdsRef.current.has(song.id)
    ) {
      autoDispatchedSongIdsRef.current.add(song.id);
      void handleTriggerAiSeparation(song);
    }
  }, [playing, workerStatus?.homePc.online, handleTriggerAiSeparation]);

  // 4) Seamless 4-Stem Loader & Mid-Song Handoff (IndexedDB first, then authenticated server proxy)
  useEffect(() => {
    if (!playing || playing.mode !== 'stem_ai') return;
    const song = playing.song as SongRecord;
    const stemsKey = `${playing.id}:${song.canonicalKey}:${song.audioFormat}`;
    if (loadedStemsKeyRef.current === stemsKey) return;

    const hasRemoteStems = Boolean(
      song.status === 'ready' &&
        (song.driveFiles?.vocals?.fileId ||
          song.driveFiles?.localCached ||
          song.driveFiles?.vocals?.localOnly)
    );

    let cancelled = false;

    const activateBlobs = async (
      blobs: Record<StemName, Blob>,
      formatLabel: string,
      fromCache: boolean
    ) => {
      const eng = engineRef.current;
      if (!eng || cancelled || activeQueueItemIdRef.current !== playing.id) return;

      originalVocalsBlobRef.current = blobs.vocals;
      const ytPos = stageRef.current?.ytGetCurrentTime() ?? 0;
      const resumeSec = ytPos > 0.2 ? ytPos : currentTimeSecRef.current;
      const wasPlaying = isPlayingRef.current || resumeSec > 0.2;

      await eng.loadBlobs(blobs);
      if (cancelled || activeQueueItemIdRef.current !== playing.id) return;

      loadedStemsKeyRef.current = stemsKey;
      await eng.seek(resumeSec);
      const started = wasPlaying ? await eng.play() : false;
      syncEngineSnapshot();

      if (wasPlaying && !started && eng.getState().audioContextState !== 'running') {
        setAudioUnlockNeeded(true);
        showToast('แยก 4 แทร็กเสร็จแล้ว! กดปุ่มเปิดเสียง 4 แทร็กด้านล่างเพื่อเริ่มปรับเสียง');
      } else {
        setAudioUnlockNeeded(false);
        showToast(
          fromCache
            ? `เปิด 4 แทร็กจาก IndexedDB ทันที (${formatLabel})`
            : `แยก 4 แทร็กเสร็จแล้ว! สลับเข้าสู่ระบบปรับเสียงแยกชิ้น (${formatLabel}) อัตโนมัติ`
        );
      }
    };

    void (async () => {
      try {
        const cached = await karaokeCache.get(song.canonicalKey);
        if (cached && !cancelled) {
          if (
            (!song.lyricsSynced || song.lyricsSynced.length === 0) &&
            cached.lyricsSynced.length > 0 &&
            stageLyrics.length === 0
          ) {
            setStageLyrics(cached.lyricsSynced);
          }
          await activateBlobs(cached.stems, cached.audioFormat.toUpperCase(), true);
          return;
        }

        if (!hasRemoteStems || !engineRef.current) return;

        setIsLoadingStems(true);
        showToast(`กำลังโหลด 4 แทร็ก (${song.audioFormat.toUpperCase()}) เข้าสู่เครื่อง...`);
        const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
        const blobs = {} as Record<StemName, Blob>;
        for (const stem of STEM_NAMES) {
          const fileMeta = song.driveFiles?.[stem];
          blobs[stem] = await adapter.downloadStemViaProxy(
            {
              canonicalKey: song.canonicalKey,
              format: song.audioFormat,
              stem,
              fileId: fileMeta?.fileId || undefined,
            },
            hostToken
          );
          if (cancelled) return;
        }

        const sub = await fetchSubtitlesForSong(song);
        await karaokeCache.put(
          {
            canonicalKey: song.canonicalKey,
            title: song.title,
            artist: song.artist,
            audioFormat: song.audioFormat,
            durationSec: song.durationSec,
            stems: blobs,
            lyricsSynced: sub.lines.length > 0 ? sub.lines : song.lyricsSynced || [],
            lyricsUpdatedAt: sub.updatedAt ?? undefined,
          },
          room?.settings.indexedDbQuotaMb ?? 5120
        );
        await refreshCacheStats();
        await activateBlobs(blobs, song.audioFormat.toUpperCase(), false);
      } catch (err) {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : 'โหลดไฟล์ 4 แทร็กไม่สำเร็จ');
        }
      } finally {
        if (!cancelled) setIsLoadingStems(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    playing,
    hostToken,
    roomCode,
    room?.settings.indexedDbQuotaMb,
    fetchSubtitlesForSong,
    refreshCacheStats,
    showToast,
    syncEngineSnapshot,
    stageLyrics.length,
  ]);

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

  const handleSelectVoice = useCallback(
    async (voiceId: string | null) => {
      const eng = engineRef.current;
      const song = playing ? (playing.song as SongRecord) : null;
      if (!eng || !song || !engineLoaded) return;

      setIsSwappingVoice(true);
      try {
        if (voiceId === null) {
          await eng.clearAiVocal();
          if (eng.getState().levels.vocals === 0) {
            eng.setStemLevel('vocals', 100);
          }
          setActiveVoiceId(null);
          syncEngineSnapshot();
          showToast('ปิดแทร็กเสียงโคลน AI แล้ว');
          return;
        }

        const cover = song.driveFiles?.voiceCovers?.[voiceId];
        let blob = voiceVocalBlobsRef.current.get(voiceId);
        if (!blob) {
          const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
          blob = await adapter.downloadStemViaProxy(
            {
              canonicalKey: song.canonicalKey,
              format: cover?.audioFormat || song.audioFormat || 'flac',
              stem: 'vocals',
              voiceId,
              fileId: cover?.fileId || undefined,
            },
            hostToken
          );
          voiceVocalBlobsRef.current.set(voiceId, blob);
        }

        await eng.setAiVocalBlob(blob);
        setActiveVoiceId(voiceId);
        syncEngineSnapshot();
        const verTag = cover?.version ? ` v${cover.version}` : '';
        showToast(
          `โหลดแทร็กเสียง "${cover?.voiceName || voiceId}${verTag}" แล้ว! ปรับร้องคู่กับศิลปิน หรือกด "เสียง AI เดี่ยว" ได้เลย`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'โหลดแทร็กเสียง AI ไม่สำเร็จ');
      } finally {
        setIsSwappingVoice(false);
      }
    },
    [playing, engineLoaded, roomCode, hostToken, syncEngineSnapshot, showToast]
  );

  const handleApplyVocalBlend = useCallback(
    (preset: 'solo_ai' | 'duet' | 'orig_only') => {
      const eng = engineRef.current;
      if (!eng) return;
      if (preset === 'solo_ai') {
        eng.setStemLevel('vocals', 0);
        eng.setStemLevel('ai_vocals', 100);
        eng.setMuted('ai_vocals', false);
        showToast('โหมดเสียง AI เดี่ยว (ศิลปิน 0% • AI 100%)');
      } else if (preset === 'duet') {
        eng.setStemLevel('vocals', 65);
        eng.setStemLevel('ai_vocals', 85);
        eng.setMuted('vocals', false);
        eng.setMuted('ai_vocals', false);
        showToast('โหมดร้องคู่ศิลปิน Duet (ศิลปิน 65% • AI 85%)');
      } else {
        eng.setStemLevel('vocals', 100);
        eng.setStemLevel('ai_vocals', 0);
        eng.setMuted('vocals', false);
        showToast('โหมดศิลปินต้นฉบับ (ศิลปิน 100% • AI 0%)');
      }
      syncEngineSnapshot();
    },
    [syncEngineSnapshot, showToast]
  );

  const handleDeleteVoiceCover = useCallback(
    async (coverKey: string) => {
      const song = playing ? (playing.song as SongRecord) : null;
      if (!song) return;
      if (activeVoiceId === coverKey) {
        await handleSelectVoice(null);
      }
      voiceVocalBlobsRef.current.delete(coverKey);
      const res = await fetch('/api/voices/covers', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          ...(hostToken ? { 'x-host-token': hostToken } : {}),
        },
        body: JSON.stringify({
          roomCode,
          hostToken,
          songId: song.id,
          coverId: coverKey,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'ลบเวอร์ชันเสียงร้องไม่สำเร็จ');
      }
      await fetchHostQueue();
      showToast('ลบเวอร์ชันเสียงร้องเรียบร้อยแล้ว (ลบทั้งใน Supabase และ Google Drive)');
    },
    [playing, activeVoiceId, handleSelectVoice, roomCode, hostToken, fetchHostQueue, showToast]
  );

  const handleExportFullCover = useCallback(
    (voiceId: string, outFormat: 'mp3' | 'flac') => {
      const song = playing ? (playing.song as SongRecord) : null;
      if (!song) return;
      const cover = song.driveFiles?.voiceCovers?.[voiceId];
      const verTag = cover?.version ? `_v${cover.version}` : '';
      const qs = new URLSearchParams({
        roomCode,
        canonicalKey: song.canonicalKey,
        format: cover?.audioFormat || song.audioFormat || 'flac',
        voiceId,
        outFormat,
        title: `${song.title}_${cover?.voiceName || voiceId}${verTag}`,
      });
      if (hostToken) qs.set('hostToken', hostToken);
      const a = document.createElement('a');
      a.href = `/api/voices/export?${qs.toString()}`;
      a.download = `${song.title}_AI_Cover${verTag}.${outFormat}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(`กำลังรวมเสียงร้อง + ดนตรีเป็นไฟล์เต็ม (.${outFormat.toUpperCase()})...`);
    },
    [playing, roomCode, hostToken, showToast]
  );

  const settings = room?.settings ?? DEFAULT_ROOM_SETTINGS;
  const playingSongRecord = playing ? (playing.song as SongRecord) : null;
  const sortedVoiceCovers: VoiceCoverFile[] = playingSongRecord?.driveFiles?.voiceCovers
    ? Object.entries(playingSongRecord.driveFiles.voiceCovers)
        .map(([k, v]) => ({ ...v, coverId: v.coverId || k, version: v.version ?? 1 }))
        .sort((a, b) => {
          const nameCmp = (a.voiceName || '').localeCompare(b.voiceName || '');
          if (nameCmp !== 0) return nameCmp;
          return (a.version ?? 1) - (b.version ?? 1);
        })
    : [];

  const handlePlayPause = useCallback(() => {
    if (engineLoaded && stageMode === 'stem_ai') {
      const eng = engineRef.current;
      if (!eng) return;
      void (isPlaying ? eng.pause() : eng.play()).then(() => {
        setAudioUnlockNeeded(false);
        syncEngineSnapshot();
      });
    } else if (stageYoutubeId) {
      void engineRef.current?.unlockAudio();
      if (isPlaying) {
        stageRef.current?.ytPause();
        setIsPlaying(false);
      } else {
        stageRef.current?.ytPlay();
        setIsPlaying(true);
      }
    }
  }, [engineLoaded, stageMode, isPlaying, stageYoutubeId, syncEngineSnapshot]);

  const handleSeek = useCallback(
    (sec: number) => {
      const target = Math.max(0, sec);
      setCurrentTimeSec(target);
      if (engineLoaded && stageMode === 'stem_ai') {
        void engineRef.current?.seek(target).then(syncEngineSnapshot);
      }
      if (stageYoutubeId) {
        stageRef.current?.ytSeek(target);
      }
    },
    [engineLoaded, stageMode, stageYoutubeId, syncEngineSnapshot]
  );

  const handleMasterVolumeChange = useCallback(
    (val: number) => {
      engineRef.current?.setMasterVolume(val);
      if (!engineLoaded) {
        stageRef.current?.ytSetVolume(val);
      }
      setMasterVolume(val);
    },
    [engineLoaded]
  );

  const handleToggleLyricsOverlay = useCallback(() => {
    setShowLyricsOverlay((prev) => {
      const next = !prev;
      if (activeCanonicalKey) {
        localStorage.setItem(`bandbox_cc_${activeCanonicalKey}`, next ? 'on' : 'off');
      }
      showToast(next ? 'เปิดเนื้อร้องคาราโอเกะแล้ว (CC ON)' : 'ปิดเนื้อร้องคาราโอเกะของเราแล้ว (CC OFF)');
      return next;
    });
  }, [activeCanonicalKey, showToast]);

  const handleAdjustSyncOffset = useCallback(
    (delta: number) => {
      setSyncOffsetMs((prev) => {
        const next = prev + delta;
        if (activeCanonicalKey) {
          const key = `bandbox_lyrics_offset_${activeCanonicalKey}_${lyricsAlignedByWorker ? 'aligned' : 'raw'}`;
          localStorage.setItem(key, String(next));
        }
        if (playingSongRecord) {
          persistSyncOffsetToCloud(playingSongRecord.id, next);
        }
        return next;
      });
    },
    [activeCanonicalKey, lyricsAlignedByWorker, playingSongRecord, persistSyncOffsetToCloud]
  );

  const handleResetSyncOffset = useCallback(() => {
    setSyncOffsetMs(0);
    if (activeCanonicalKey) {
      const key = `bandbox_lyrics_offset_${activeCanonicalKey}_${lyricsAlignedByWorker ? 'aligned' : 'raw'}`;
      localStorage.removeItem(key);
    }
    if (playingSongRecord) {
      persistSyncOffsetToCloud(playingSongRecord.id, 0);
    }
  }, [activeCanonicalKey, lyricsAlignedByWorker, playingSongRecord, persistSyncOffsetToCloud]);

  const handleSyncFirstLineHere = useCallback(() => {
    if (stageLyrics.length === 0) return;
    const next = Math.round((stageLyrics[0].start - currentTimeSecRef.current) * 1000);
    setSyncOffsetMs(next);
    if (activeCanonicalKey) {
      const key = `bandbox_lyrics_offset_${activeCanonicalKey}_${lyricsAlignedByWorker ? 'aligned' : 'raw'}`;
      localStorage.setItem(key, String(next));
    }
    if (playingSongRecord) {
      persistSyncOffsetToCloud(playingSongRecord.id, next);
    }
    showToast(`ซิงค์ท่อนแรกตรงนี้แล้ว (${(next / 1000).toFixed(1)}s) และจำค่าไว้บนคลาวด์ให้เพลงนี้!`);
  }, [
    stageLyrics,
    activeCanonicalKey,
    lyricsAlignedByWorker,
    playingSongRecord,
    persistSyncOffsetToCloud,
    showToast,
  ]);

  const canRealignLyrics = Boolean(
    playingSongRecord &&
      playingSongRecord.status === 'ready' &&
      stageMode === 'stem_ai' &&
      (workerStatus ? workerStatus.homePc.online : true)
  );
  const canControlPlayback = engineLoaded || Boolean(stageYoutubeId);

  const exitFullscreenThen = useCallback((action: () => void) => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    if (document.fullscreenElement || doc.webkitFullscreenElement) {
      const p = document.exitFullscreen
        ? document.exitFullscreen()
        : Promise.resolve(doc.webkitExitFullscreen?.());
      void Promise.resolve(p)
        .catch(() => {})
        .finally(() => action());
    } else {
      action();
    }
  }, []);

  return (
    <div className="mx-auto flex min-h-screen max-w-[1580px] flex-col gap-4 px-3 pb-24 pt-3 sm:px-5 sm:pt-4">
      {/* Slim YouTube Music–Style Top Navigation Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-white/8 pb-3">
        <div className="flex items-center gap-2.5">
          <Link
            href="/"
            className="rounded-full p-2 text-slate-300 transition hover:bg-white/10 hover:text-white"
            aria-label="กลับหน้าหลัก"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#ff5a1f] text-white">
              <Radio className="h-4 w-4" />
            </span>
            <h1 className="font-display text-base font-bold text-white">
              {room?.name || `BandBox ${roomCode}`}
            </h1>
            <span className="rounded-md bg-white/8 px-2 py-0.5 font-mono-tech text-xs font-semibold text-slate-300">
              {roomCode}
            </span>
          </div>
        </div>

        {/* Center YouTube Music–Style Search / Add Song Trigger */}
        <button
          type="button"
          onClick={() => setAddOpen(true)}
          className="order-3 flex w-full items-center gap-2.5 rounded-full border border-white/12 bg-[#141720] px-4 py-2 text-left text-sm text-slate-400 transition hover:border-white/25 hover:bg-[#1a1d27] hover:text-slate-200 md:order-2 md:max-w-md md:flex-1"
        >
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <span className="truncate">ค้นหาเพลง YouTube หรือเลือกจากคลังพร้อมร้อง...</span>
        </button>

        {/* Right Compact Action Buttons */}
        <div className="order-2 flex flex-wrap items-center gap-1.5 md:order-3">
          {workerStatus && (
            <button
              type="button"
              onClick={() => void refreshWorkerStatus()}
              title={
                workerStatus.homePc.online
                  ? `${workerStatus.homePc.gpu || 'GPU Worker'} • ${
                      workerStatus.homePc.currentTaskLabel || 'พร้อมรับงาน'
                    }${workerStatus.homePc.tunnelConnected ? ' (Cloudflare Tunnel ✓)' : ''}`
                  : 'AI แยกเสียงบนคอมที่บ้านกำลัง OFFLINE • เปิดแอป BandBox AI Studio บนคอมเพื่อเริ่มทำงาน (เพลงที่แยกไว้แล้วยังร้องจาก Drive ได้ปกติ)'
              }
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                workerStatus.homePc.online
                  ? workerStatus.homePc.busyLane1 || workerStatus.homePc.busyLane2
                    ? 'border-amber-400/35 bg-amber-500/12 text-amber-200 hover:bg-amber-500/20'
                    : 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200 hover:bg-emerald-500/20'
                  : 'border-rose-400/35 bg-rose-500/12 text-rose-200 hover:bg-rose-500/20'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  workerStatus.homePc.online
                    ? workerStatus.homePc.busyLane1 || workerStatus.homePc.busyLane2
                      ? 'animate-pulse bg-amber-400'
                      : 'bg-emerald-400'
                    : 'bg-rose-400'
                }`}
              />
              {workerStatus.homePc.online
                ? workerStatus.homePc.busyLane1 || workerStatus.homePc.busyLane2
                  ? 'AI: กำลังทำงาน'
                  : 'AI: ONLINE'
                : 'AI: OFFLINE'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setVoiceOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/12 bg-white/6 px-3 py-1.5 text-xs font-semibold text-fuchsia-200 transition hover:bg-fuchsia-500/20"
          >
            <Sparkles className="h-3.5 w-3.5" />
            โคลนเสียง
          </button>
          <button
            type="button"
            onClick={() => setQrOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/12 bg-white/6 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-white/12"
          >
            <QrCode className="h-3.5 w-3.5" />
            QR เพื่อน
          </button>
          <button
            type="button"
            onClick={() => {
              void refreshWorkerStatus();
              void refreshCacheStats();
              setSettingsOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/12 bg-white/6 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-white/12"
            title={`แคชในเครื่อง ${cacheStats.songCount} เพลง • ค่าเริ่มต้น ${settings.audioFormat.toUpperCase()}`}
          >
            <Settings className="h-3.5 w-3.5" />
            ตั้งค่า
          </button>
        </div>
      </header>

      {/* Main Responsive Stage + Mixer + YouTube Music Tabbed Queue Layout */}
      <div className="grid flex-1 grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Pure 16:9 Stage + JBL BandBox Trio 4-Stem Mixer */}
        <div className="flex flex-col gap-4 lg:col-span-8">
          <StagePlayer
            ref={stageRef}
            title={stageTitle}
            artist={stageArtist}
            thumbnailUrl={playingSongRecord?.thumbnailUrl ?? null}
            youtubeId={stageYoutubeId}
            mode={stageMode}
            isPlaying={isPlaying}
            hasAudioLoaded={engineLoaded}
            currentTimeSec={currentTimeSec}
            durationSec={durationSec}
            masterVolume={masterVolume}
            tempoRate={tempoRate}
            lyrics={stageLyrics}
            showLyricsOverlay={showLyricsOverlay}
            syncOffsetMs={syncOffsetMs}
            lyricsMode={lyricsMode}
            isRealigningLyrics={isRealigningLyrics}
            canRealignLyrics={canRealignLyrics}
            syncSavedToCloud={syncSavedToCloud}
            mvIntroEndSec={mvIntroEndSec}
            statusBanner={statusBanner}
            onPlayPause={handlePlayPause}
            onSeek={handleSeek}
            onSkipNext={() => void handleSkipNext()}
            onMasterVolumeChange={handleMasterVolumeChange}
            onToggleLyricsOverlay={handleToggleLyricsOverlay}
            onSkipMvIntro={() => {
              if (mvIntroEndSec > 0) handleSeek(mvIntroEndSec);
            }}
            onFullscreenChange={setIsFullscreen}
            onYoutubeClockTick={(tick) => {
              if (!engineLoaded || stageMode === 'karaoke_direct') {
                setCurrentTimeSec(tick.currentTimeSec);
                if (tick.durationSec > 0) setDurationSec(tick.durationSec);
                setIsPlaying(tick.isPlaying);
              }
            }}
            onYoutubeEnded={() => void handleSkipNext()}
            onAdjustSyncOffset={handleAdjustSyncOffset}
            onResetSyncOffset={handleResetSyncOffset}
            onSyncFirstLineHere={handleSyncFirstLineHere}
            onAiRealignLyrics={() => void handleAiRealignLyrics()}
            upcomingQueue={queued.slice(0, 6)}
            cachedKeys={cachedKeys}
            onPlayQueueItem={(id) => void handleQueueAction('set_playing', id)}
            onExitAndOpenAddSong={() => exitFullscreenThen(() => setAddOpen(true))}
            onExitAndOpenVoiceStudio={() => exitFullscreenThen(() => setVoiceOpen(true))}
            onExitAndOpenQr={() => exitFullscreenThen(() => setQrOpen(true))}
            mixerProps={{
              levels,
              muted,
              solo,
              pitchSemitones,
              lockDrumsPitch,
              hasAiVocalLoaded,
              songStatus: playing ? (playing.song as SongRecord).status : null,
              isDispatchingAi,
              voiceCovers: sortedVoiceCovers,
              activeVoiceId,
              isSwappingVoice,
              onLevelChange: (stem, val) => {
                engineRef.current?.setStemLevel(stem, val);
                setLevels((prev) => ({ ...prev, [stem]: val }));
              },
              onToggleMute: (stem) => {
                engineRef.current?.toggleMute(stem);
                syncEngineSnapshot();
              },
              onToggleSolo: (stem) => {
                engineRef.current?.toggleSolo(stem);
                syncEngineSnapshot();
              },
              onPitchChange: (semi) => {
                setPitchSemitones(semi);
                void engineRef.current?.setPitch(semi);
              },
              onTempoChange: (rate) => {
                setTempoRate(rate);
                void engineRef.current?.setTempo(rate);
              },
              onToggleLockDrumsPitch: () => {
                const next = !lockDrumsPitch;
                setLockDrumsPitch(next);
                void engineRef.current?.setLockDrumsPitch(next);
              },
              onResetAll: () => {
                void engineRef.current?.resetAll().then(syncEngineSnapshot);
              },
              onSelectVoice: (vid) => void handleSelectVoice(vid),
              onApplyVocalBlend: handleApplyVocalBlend,
              onTriggerAiSeparation: () => void handleTriggerAiSeparation(),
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
            engineLoaded={engineLoaded}
            hasAiVocalLoaded={hasAiVocalLoaded}
            audioUnlockNeeded={audioUnlockNeeded}
            songStatus={playing ? (playing.song as SongRecord).status : null}
            songErrorMessage={playing ? (playing.song as SongRecord).errorMessage : null}
            driveUploadWarning={
              playing ? (playing.song as SongRecord).driveFiles?.driveUploadError ?? null : null
            }
            isLoadingStems={isLoadingStems}
            isDispatchingAi={isDispatchingAi}
            hasActiveSong={Boolean(playing)}
            workerOnline={workerStatus ? workerStatus.homePc.online : null}
            workerCurrentTask={workerStatus?.homePc.currentTaskLabel ?? null}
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
            onMasterVolumeChange={handleMasterVolumeChange}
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
            onTriggerAiSeparation={() => void handleTriggerAiSeparation()}
            onUnlockAudio={() => {
              const eng = engineRef.current;
              if (!eng) return;
              void (async () => {
                await eng.unlockAudio();
                const ytPos = stageRef.current?.ytGetCurrentTime() ?? 0;
                const resumeSec = ytPos > 0.2 ? ytPos : currentTimeSecRef.current;
                await eng.seek(resumeSec);
                await eng.play();
                setAudioUnlockNeeded(false);
                syncEngineSnapshot();
              })();
            }}
            voiceCovers={sortedVoiceCovers}
            activeVoiceId={activeVoiceId}
            isSwappingVoice={isSwappingVoice}
            onSelectVoice={(vid) => void handleSelectVoice(vid)}
            onApplyVocalBlend={handleApplyVocalBlend}
            onOpenVoiceStudio={() => setVoiceOpen(true)}
            onExportFullCover={handleExportFullCover}
            localhostUpgradeUrl={localhostUpgradeUrl}
          />
        </div>

        {/* Right: YouTube Music Tabbed Queue / Lyrics / Wishlist Panel */}
        <div className="lg:col-span-4">
          <QueuePanel
            playing={playing}
            queued={queued}
            wishlistCount={wishlistCount}
            wishlist={wishlist}
            cachedKeys={cachedKeys}
            roomAudioFormat={settings.audioFormat}
            lyrics={stageLyrics}
            currentTimeSec={currentTimeSec}
            syncOffsetMs={syncOffsetMs}
            isPlaying={isPlaying}
            onAddSongClick={() => setAddOpen(true)}
            onPlayItem={(id) => void handleQueueAction('set_playing', id)}
            onPlayNext={(id) => void handleQueueAction('play_next', id)}
            onMove={(id, dir) => void handleQueueAction(dir, id)}
            onRemove={(id) => void handleQueueAction('remove', id)}
            onReprocessFormat={(id) => void handleQueueAction('reprocess_format', id)}
            onSeekToTime={handleSeek}
          />
        </div>
      </div>

      {/* Unified Sticky YouTube Music Bottom Playback Control Bar */}
      {!isFullscreen && (
        <PlayerControlBar
          title={stageTitle}
          artist={stageArtist}
          thumbnailUrl={playingSongRecord?.thumbnailUrl ?? null}
          mode={stageMode}
          hasAudioLoaded={engineLoaded}
          isPlaying={isPlaying}
          canControlPlayback={canControlPlayback}
          currentTimeSec={currentTimeSec}
          durationSec={durationSec}
          masterVolume={masterVolume}
          isFullscreen={isFullscreen}
          showLyricsOverlay={showLyricsOverlay}
          hasLyrics={stageLyrics.length > 0}
          syncOffsetMs={syncOffsetMs}
          lyricsMode={lyricsMode}
          isRealigningLyrics={isRealigningLyrics}
          canRealignLyrics={canRealignLyrics}
          syncSavedToCloud={syncSavedToCloud}
          onPlayPause={handlePlayPause}
          onSeek={handleSeek}
          onSkipNext={() => void handleSkipNext()}
          onMasterVolumeChange={handleMasterVolumeChange}
          onToggleFullscreen={() => stageRef.current?.toggleFullscreen()}
          onToggleLyricsOverlay={handleToggleLyricsOverlay}
          onAdjustSyncOffset={handleAdjustSyncOffset}
          onResetSyncOffset={handleResetSyncOffset}
          onSyncFirstLineHere={handleSyncFirstLineHere}
          onAiRealignLyrics={() => void handleAiRealignLyrics()}
        />
      )}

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

      <VoiceCloneDialog
        open={voiceOpen}
        roomCode={roomCode}
        hostToken={hostToken}
        playingSong={playingSongRecord}
        activeVoiceId={activeVoiceId}
        onSelectVoice={(vid) => void handleSelectVoice(vid)}
        onExportFullCover={handleExportFullCover}
        onDeleteVoiceCover={handleDeleteVoiceCover}
        onRefreshRoom={() => void fetchHostQueue()}
        onToast={showToast}
        localhostUpgradeUrl={localhostUpgradeUrl}
        onClose={() => setVoiceOpen(false)}
      />
    </div>
  );
}
