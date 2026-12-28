'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, QrCode, Radio, Settings, Sparkles } from 'lucide-react';
import { BandBoxMixer } from '@/components/BandBoxMixer';
import { StagePlayer, type StagePlayerHandle } from '@/components/StagePlayer';
import { PlayerControlBar } from '@/components/PlayerControlBar';
import { QueuePanel } from '@/components/QueuePanel';
import { YouTubeMusicSearchBar, type SongSubmitPayload } from '@/components/YouTubeMusicSearchBar';
import { InlineSearchResultsView } from '@/components/InlineSearchResultsView';
import { QrShareDialog } from '@/components/QrShareDialog';
import { SettingsDialog } from '@/components/SettingsDialog';
import { VoiceCloneDialog } from '@/components/VoiceCloneDialog';
import {
  StemMixerEngine,
  type DecodableStemBlobs,
  type DecodedStemBuffers,
} from '@/lib/audio/stem-mixer-engine';
import {
  createPlaybackClockStore,
  type PlaybackClockStore,
} from '@/lib/audio/playback-clock-store';
import { karaokeCache, type CacheStats } from '@/lib/cache/indexeddb-cache';
import {
  detectDeviceAudioProfile,
  detectTabletWebGpuCapability,
  type DeviceAudioProfile,
  type TabletCapabilityReport,
} from '@/lib/ai/tablet-capability';
import { GoogleDriveGasAdapter } from '@/lib/storage/drive-client';
import { getSupabaseBrowserClient } from '@/lib/data/supabase-client';
import { canonicalizeSource } from '@/lib/karaoke-detect';
import {
  DEFAULT_ROOM_SETTINGS,
  STEM_NAMES,
  clampLyricsFontScale,
  getVoiceCoverKey,
  type AudioFormat,
  type LyricsAlignmentMode,
  type MixerChannelName,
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

function fingerprintQueueItem(item: QueueItem | null): string {
  if (!item) return 'null';
  const s = item.song as SongRecord;
  const df = s.driveFiles;
  const vcKeys = df?.voiceCovers ? Object.keys(df.voiceCovers).sort().join(',') : '';
  return [
    item.id,
    item.position,
    item.mode,
    item.status,
    item.isPriorityJump ? '1' : '0',
    s.id,
    s.status,
    s.audioFormat,
    s.durationSec,
    s.lyricsSource || '',
    s.lyricsSynced?.length || 0,
    s.errorMessage || '',
    df?.vocals?.fileId || '',
    df?.backing_vocals?.fileId || '',
    df?.backing_vocals?.localOnly ? '1' : '0',
    df?.leadSplitDone ? '1' : '0',
    df?.localCached ? '1' : '0',
    df?.vocals?.localOnly ? '1' : '0',
    df?.subtitles?.updatedAt || '',
    df?.subtitles?.mode || '',
    df?.lyricsOffsetMs ?? '',
    df?.driveUploadError || '',
    vcKeys,
  ].join('|');
}

function fingerprintQueuePayload(data: QueueApiPayload): string {
  const r = data.room;
  const rs = r?.settings;
  const roomSig = r
    ? [
        r.id,
        r.name,
        rs?.audioFormat,
        rs?.replaceExistingFormat ? '1' : '0',
        rs?.allowGuestReorder ? '1' : '0',
        rs?.indexedDbQuotaMb,
        rs?.lyricsFont || 'plex_looped',
        rs?.lyricsCustomFont || '',
        rs?.lyricsFontScale ?? 1.0,
      ].join('|')
    : 'null';
  const playingSig = fingerprintQueueItem(data.playing);
  const queuedSig = data.queued.map(fingerprintQueueItem).join(';');
  const wishSig = data.wishlist.map((w) => `${w.id}:${w.song.status}`).join(';');
  return `${roomSig}#${playingSig}#${queuedSig}#${data.wishlistCount}#${wishSig}`;
}

export default function HostStagePage() {
  const params = useParams<{ roomCode: string }>();
  const roomCode = (params.roomCode || 'DEMO01').toUpperCase();

  // Isolated 60fps PlaybackClockStore — ZERO 60fps React re-renders on HostStagePage!
  const clockStoreRef = useRef<PlaybackClockStore | null>(null);
  const clockStoreDisposedRef = useRef(false);
  const [, setClockStoreEpoch] = useState(0);
  if (!clockStoreRef.current) {
    clockStoreRef.current = createPlaybackClockStore();
  }
  const clockStore = clockStoreRef.current;

  const deviceProfileRef = useRef<DeviceAudioProfile | null>(null);
  const getDeviceProfile = useCallback((): DeviceAudioProfile => {
    if (!deviceProfileRef.current) {
      deviceProfileRef.current = detectDeviceAudioProfile();
    }
    return deviceProfileRef.current;
  }, []);

  const engineRef = useRef<StemMixerEngine | null>(null);
  const stageRef = useRef<StagePlayerHandle | null>(null);
  const activeQueueItemIdRef = useRef<string | null>(null);
  const loadedStemsKeyRef = useRef<string | null>(null);
  const loadingStemsKeyRef = useRef<string | null>(null);
  const backingUpgradedKeyRef = useRef<string | null>(null);
  const pendingUnloadPromiseRef = useRef<Promise<void> | null>(null);
  const fetchedSubtitlesKeyRef = useRef<string | null>(null);
  const syncSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoDispatchedSongIdsRef = useRef<Set<string>>(new Set());
  const originalVocalsBlobRef = useRef<Blob | null>(null);
  const voiceVocalBlobsRef = useRef<Map<string, Blob>>(new Map());
  const lastQueueFingerprintRef = useRef<string>('');
  const realtimeDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isPlayingRef = useRef(false);
  const playingRef = useRef<QueueItem | null>(null);
  const stageLyricsRef = useRef<SyncedLine[]>([]);
  const handleSkipNextRef = useRef<() => Promise<void>>(async () => {});
  const syncEngineSnapshotRef = useRef<() => void>(() => {});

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

  // Mixer UI state synced from StemMixerEngine (4 core stems + optional Backing Chorus + independent AI Vocals track)
  const [engineLoaded, setEngineLoaded] = useState(false);
  const [hasBackingVocalLoaded, setHasBackingVocalLoaded] = useState(false);
  const [hasAiVocalLoaded, setHasAiVocalLoaded] = useState(false);
  const [engineBackend, setEngineBackend] = useState('idle');
  const [isPlaying, setIsPlaying] = useState(false);
  const [durationSec, setDurationSec] = useState(0);
  const [levels, setLevels] = useState<MixerLevels>({
    vocals: 100,
    backing_vocals: 100,
    ai_vocals: 0,
    guitar: 100,
    drums: 100,
    others: 100,
  });
  const [muted, setMuted] = useState<MixerFlags>({
    vocals: false,
    backing_vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  });
  const [solo, setSolo] = useState<MixerFlags>({
    vocals: false,
    backing_vocals: false,
    ai_vocals: false,
    guitar: false,
    drums: false,
    others: false,
  });
  const [masterVolume, setMasterVolume] = useState(90);
  const [pitchSemitones, setPitchSemitones] = useState(0);
  const [tempoRate, setTempoRate] = useState(1.0);
  const [lockDrumsPitch, setLockDrumsPitch] = useState(true);

  // Inline YouTube Music Search & Modals
  const [searchViewOpen, setSearchViewOpen] = useState(false);
  const [submittedSearchQuery, setSubmittedSearchQuery] = useState('');
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [requestedBy, setRequestedBy] = useState('Host');
  const [qrOpen, setQrOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [activeVoiceId, setActiveVoiceId] = useState<string | null>(null);
  const [loadingVoiceId, setLoadingVoiceId] = useState<string | null>(null);
  const [pendingVoiceCover, setPendingVoiceCover] = useState<{
    songId: string;
    coverId: string;
    voiceName: string;
    version: number;
  } | null>(null);
  const [isSwappingVoice, setIsSwappingVoice] = useState(false);
  const voiceFetchInFlightRef = useRef<Map<string, Promise<Blob>>>(new Map());
  const voiceSwapSeqRef = useRef(0);
  const pendingOptimisticItemsRef = useRef<Map<string, QueueItem>>(new Map());
  const pendingDeletedIdsRef = useRef<Set<string>>(new Set());
  const optimisticSeqRef = useRef(0);
  const [localhostUpgradeUrl, setLocalhostUpgradeUrl] = useState<string | null>(null);
  const [workerStatus, setWorkerStatus] = useState<WorkerHealthStatus | null>(null);
  const [tabletCapability, setTabletCapability] = useState<TabletCapabilityReport | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats>({ songCount: 0, totalBytes: 0, entries: [] });
  const [cachedKeys, setCachedKeys] = useState<Set<string>>(new Set());
  const [prefetchingKey, setPrefetchingKey] = useState<string | null>(null);
  const [preloadedReadyKey, setPreloadedReadyKey] = useState<string | null>(null);

  const preloadedNextRef = useRef<{
    canonicalKey: string;
    audioFormat: AudioFormat;
    buffers: DecodedStemBuffers;
    originalVocalsBlob: Blob;
    lyricsSynced: SyncedLine[];
  } | null>(null);
  const prefetchInFlightRef = useRef(false);
  const autoPlayNextRef = useRef(false);
  const hasLoadedInitialQueueRef = useRef(false);
  const [autoPlayRequestId, setAutoPlayRequestId] = useState(0);

  isPlayingRef.current = isPlaying;
  playingRef.current = playing;
  stageLyricsRef.current = stageLyrics;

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
    clockStore.syncFromEngine();
    const st = eng.getState();
    setEngineLoaded(st.loaded);
    setHasBackingVocalLoaded(st.hasBackingVocalLoaded);
    setHasAiVocalLoaded(st.hasAiVocalLoaded);
    setEngineBackend(st.engineBackend);
    setIsPlaying(st.isPlaying);
    setDurationSec(st.durationSec);
    setLevels(st.levels);
    setMuted(st.muted);
    setSolo(st.solo);
    setMasterVolume(st.masterVolume);
    setPitchSemitones(st.pitchSemitones);
    setTempoRate(st.tempoRate);
    setLockDrumsPitch(st.lockDrumsPitch);
  }, [clockStore]);
  syncEngineSnapshotRef.current = syncEngineSnapshot;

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

  const fetchHostQueue = useCallback(async (force = false) => {
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(roomCode)}/queue?role=host`,
        {
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      if (!res.ok) return;
      const data = (await res.json()) as QueueApiPayload;
      const fp = fingerprintQueuePayload(data);
      const isInitialLoad = !hasLoadedInitialQueueRef.current;
      hasLoadedInitialQueueRef.current = true;
      if (!force && fp === lastQueueFingerprintRef.current) {
        return;
      }
      if (!isInitialLoad && !playingRef.current && data.playing) {
        autoPlayNextRef.current = true;
      }
      lastQueueFingerprintRef.current = fp;
      setRoom(data.room);
      setPlaying(data.playing);
      // Exclude items currently mid-delete and preserve still-in-flight optimistic inserts
      const visibleServerQueued =
        pendingDeletedIdsRef.current.size > 0
          ? data.queued.filter((item) => !pendingDeletedIdsRef.current.has(item.id))
          : data.queued;
      if (pendingOptimisticItemsRef.current.size > 0) {
        const serverKeys = new Set<string>();
        if (data.playing) serverKeys.add(data.playing.song.canonicalKey);
        for (const item of visibleServerQueued) serverKeys.add(item.song.canonicalKey);
        const remainingOpt: QueueItem[] = [];
        for (const opt of pendingOptimisticItemsRef.current.values()) {
          if (!serverKeys.has(opt.song.canonicalKey)) {
            remainingOpt.push(opt);
          }
        }
        setQueued(
          remainingOpt.length > 0
            ? [...visibleServerQueued, ...remainingOpt].sort((a, b) => a.position - b.position)
            : visibleServerQueued
        );
      } else {
        setQueued(visibleServerQueued);
      }
      setWishlistCount(data.wishlistCount);
      setWishlist(data.wishlist);
    } catch {
      // ignore transient network errors
    }
  }, [roomCode, hostToken]);

  const handleSkipNext = useCallback(async () => {
    autoPlayNextRef.current = true;
    await engineRef.current?.pause();
    syncEngineSnapshot();
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(hostToken ? { 'x-host-token': hostToken } : {}),
        },
        body: JSON.stringify({ action: 'skip', hostToken }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        showToast(err.error || 'ข้ามเพลงไม่สำเร็จ');
        return;
      }
      const updated = (await res.json().catch(() => null)) as {
        playing?: QueueItem | null;
        queued?: QueueItem[];
        wishlistCount?: number;
        wishlist?: QueueItem[];
      } | null;
      lastQueueFingerprintRef.current = '';
      if (updated && Array.isArray(updated.queued)) {
        setPlaying(updated.playing ?? null);
        setQueued(
          updated.queued.filter((item) => !pendingDeletedIdsRef.current.has(item.id))
        );
        if (typeof updated.wishlistCount === 'number') setWishlistCount(updated.wishlistCount);
        if (Array.isArray(updated.wishlist)) setWishlist(updated.wishlist);
      } else {
        await fetchHostQueue(true);
      }
    } catch {
      showToast('ข้ามเพลงไม่สำเร็จ กรุณาลองใหม่');
    }
  }, [roomCode, hostToken, fetchHostQueue, syncEngineSnapshot, showToast]);
  handleSkipNextRef.current = handleSkipNext;

  // Mount StemMixerEngine STRICTLY ONCE (hostToken hydration NEVER recreates AudioContext!)
  useEffect(() => {
    // Handle React StrictMode dev remount cleanly if previous cleanup disposed the store
    if (clockStoreDisposedRef.current || !clockStoreRef.current) {
      clockStoreRef.current = createPlaybackClockStore();
      clockStoreDisposedRef.current = false;
      setClockStoreEpoch((n) => n + 1);
    }
    const store = clockStoreRef.current;

    const profile = getDeviceProfile();
    const engine = new StemMixerEngine();
    engine.setPreferCheaperStretch(profile.preferCheaperStretch);
    engineRef.current = engine;
    store.bindEngine(engine);

    engine.onEnded(() => {
      syncEngineSnapshotRef.current();
      void handleSkipNextRef.current();
    });

    engine.onAudioInterrupted((interrupted) => {
      setAudioUnlockNeeded(interrupted);
      syncEngineSnapshotRef.current();
    });

    let unlocked = false;
    const detachUnlockListeners = () => {
      window.removeEventListener('pointerdown', handleUserGesture);
      window.removeEventListener('touchstart', handleUserGesture);
      window.removeEventListener('keydown', handleUserGesture);
    };

    const handleUserGesture = () => {
      if (unlocked) return;
      void engine.unlockAudio().then(() => {
        if (engine.getState().audioContextState === 'running') {
          unlocked = true;
          detachUnlockListeners();
        }
      });
    };

    window.addEventListener('pointerdown', handleUserGesture, { passive: true });
    window.addEventListener('touchstart', handleUserGesture, { passive: true });
    window.addEventListener('keydown', handleUserGesture, { passive: true });

    return () => {
      detachUnlockListeners();
      engine.onAudioInterrupted(null);
      store.bindEngine(null);
      store.dispose();
      clockStoreDisposedRef.current = true;
      void engine.dispose();
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Host Realtime subscription (room-scoped filter + 250ms debounce!) + smart polling while AI is processing
  const roomId = room?.id ?? null;
  const activePlayingSongStatus = playing?.mode === 'stem_ai' ? playing.song.status : null;
  const isWaitingForPendingCover = Boolean(
    pendingVoiceCover && playing?.song?.id && pendingVoiceCover.songId === playing.song.id
  );
  const pollIntervalMs =
    activePlayingSongStatus === 'pending' ||
    activePlayingSongStatus === 'processing_lane1' ||
    activePlayingSongStatus === 'processing_lane2' ||
    isWaitingForPendingCover
      ? 3000
      : 15000;

  useEffect(() => {
    void fetchHostQueue();

    const scheduleRealtimeRefresh = () => {
      if (realtimeDebounceTimerRef.current) {
        clearTimeout(realtimeDebounceTimerRef.current);
      }
      realtimeDebounceTimerRef.current = setTimeout(() => {
        realtimeDebounceTimerRef.current = null;
        void fetchHostQueue();
      }, 250);
    };

    const sb = getSupabaseBrowserClient();
    let unsubscribe: (() => void) | null = null;
    if (sb) {
      const queueFilter = roomId ? { filter: `room_id=eq.${roomId}` } : {};
      const channel = sb
        .channel(`host_room_${roomCode}_${roomId || 'init'}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'queue_items', ...queueFilter },
          scheduleRealtimeRefresh
        )
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'songs_cache' },
          scheduleRealtimeRefresh
        )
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
      if (realtimeDebounceTimerRef.current) {
        clearTimeout(realtimeDebounceTimerRef.current);
        realtimeDebounceTimerRef.current = null;
      }
      unsubscribe?.();
    };
  }, [roomCode, roomId, fetchHostQueue, pollIntervalMs]);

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

  const handleAiRealignLyrics = useCallback(
    async (customLyrics?: string, mode: 'concert' | 'whisper' = 'concert') => {
      const song = playing ? (playing.song as SongRecord) : null;
      if (!song || song.status !== 'ready') return;
      const trimmedCustom = customLyrics?.trim() || '';
      const effectiveMode = trimmedCustom ? 'concert' : mode;
      setIsRealigningLyrics(true);
      showToast(
        trimmedCustom
          ? 'AI กำลังซิงค์เนื้อเพลงที่คุณวางกับคลื่นเสียงร้อง (~6–15 วินาที)...'
          : effectiveMode === 'whisper'
            ? 'AI กำลังถอดเนื้อเพลงจากเสียงร้องโดยตรง (~10–20 วินาที)...'
            : 'AI กำลังจับคลื่นเสียงร้องทุกคำและตัดเสียงคุย (~6–15 วินาที)...'
      );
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
            mode: effectiveMode,
            ...(trimmedCustom ? { customLyrics: trimmedCustom } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          lines?: number;
          mode?: LyricsAlignmentMode;
          banter_removed?: number;
          subtitles?: { updatedAt?: string };
          lyrics_synced?: SyncedLine[];
          error?: string;
          detail?: string;
        };
        if (!res.ok || !data.ok) {
          showToast(data.error || data.detail || 'สั่ง AI ซิงค์เสียงร้องไม่สำเร็จ');
          return;
        }
        const nextLines = Array.isArray(data.lyrics_synced) ? data.lyrics_synced : [];
        if (nextLines.length > 0) {
          setStageLyrics(nextLines);
          setLyricsAlignedByWorker(true);
          setLyricsMode(data.mode || effectiveMode);
          setSyncOffsetMs(0);
          localStorage.removeItem(`bandbox_lyrics_offset_${song.canonicalKey}_aligned`);
          await karaokeCache.updateLyrics(
            song.canonicalKey,
            nextLines,
            data.subtitles?.updatedAt
          );
        }
        await fetchHostQueue();
        const banterNote =
          typeof data.banter_removed === 'number' && data.banter_removed > 0
            ? ` (ตัดช่วงพูดคุย ${data.banter_removed} ช่วง)`
            : '';
        showToast(
          effectiveMode === 'whisper'
            ? `AI ถอดเนื้อจากเสียงร้องเสร็จแล้ว (${data.lines ?? nextLines.length} ท่อน)${banterNote} — บันทึกขึ้น Drive + Supabase เรียบร้อย!`
            : `AI ซิงค์เนื้อร้องตรงกับคลื่นเสียงแล้ว (${data.lines ?? nextLines.length} ท่อน)${banterNote} — บันทึกขึ้น Drive + Supabase เรียบร้อย!`
        );
      } catch {
        showToast('เชื่อมต่อ AI Worker เพื่อจับซับไม่สำเร็จ');
      } finally {
        setIsRealigningLyrics(false);
      }
    },
    [playing, roomCode, hostToken, fetchHostQueue, showToast]
  );

  const downloadAllStemsParallel = useCallback(
    async (song: SongRecord): Promise<DecodableStemBlobs> => {
      const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
      const fmtMap = song.driveFiles?.formats?.[song.audioFormat];
      const backingMeta = fmtMap?.backing_vocals ?? song.driveFiles?.backing_vocals;

      const corePromise = Promise.all(
        STEM_NAMES.map(async (stem) => {
          const fileMeta = fmtMap?.[stem] ?? song.driveFiles?.[stem];
          const blob = await adapter.downloadStemViaProxy(
            {
              canonicalKey: song.canonicalKey,
              format: song.audioFormat,
              stem,
              fileId: fileMeta?.fileId || undefined,
            },
            hostToken
          );
          return [stem, blob] as const;
        })
      );

      const backingPromise: Promise<Blob | undefined> = backingMeta
        ? adapter
            .downloadStemViaProxy(
              {
                canonicalKey: song.canonicalKey,
                format: song.audioFormat,
                stem: 'backing_vocals',
                fileId: backingMeta.fileId || undefined,
              },
              hostToken
            )
            .catch(() => undefined)
        : Promise.resolve(undefined);

      const [entries, backingBlob] = await Promise.all([corePromise, backingPromise]);
      const result = Object.fromEntries(entries) as DecodableStemBlobs;
      if (backingBlob) {
        result.backing_vocals = backingBlob;
      }
      return result;
    },
    [roomCode, hostToken]
  );

  // Priority Background Prefetcher (device-profile aware for iPad/Tablet memory safety!):
  // 1) Downloads up to profile.maxPrefetchSongs upcoming ready songs into IndexedDB
  // 2) Pre-decodes queued[0] AudioBuffers into RAM ONLY when profile.allowRamPredecode is true!
  useEffect(() => {
    if (!room) return;
    const profile = getDeviceProfile();

    const nextUp = queued[0];
    if (
      !profile.allowRamPredecode ||
      !nextUp ||
      nextUp.mode !== 'stem_ai' ||
      (preloadedNextRef.current &&
        (preloadedNextRef.current.canonicalKey !== nextUp.song.canonicalKey ||
          preloadedNextRef.current.audioFormat !== nextUp.song.audioFormat))
    ) {
      if (preloadedNextRef.current) {
        preloadedNextRef.current = null;
        setPreloadedReadyKey(null);
      }
    }

    if (isLoadingStems || prefetchInFlightRef.current || profile.maxPrefetchSongs <= 0) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || prefetchInFlightRef.current) return;
      prefetchInFlightRef.current = true;

      void (async () => {
        try {
          const upcomingSlice = queued.slice(0, profile.maxPrefetchSongs);

          // Pass 1: Ensure top N ready songs are cached in IndexedDB (in strict queue priority order)
          for (const item of upcomingSlice) {
            if (cancelled) return;
            const song = item.song as SongRecord;
            const hasStemsSource = Boolean(
              song.driveFiles?.vocals?.fileId ||
                song.driveFiles?.localCached ||
                song.driveFiles?.vocals?.localOnly
            );
            if (item.mode !== 'stem_ai' || song.status !== 'ready' || !hasStemsSource) {
              continue;
            }

            const existing = await karaokeCache.get(song.canonicalKey);
            if (!existing || existing.audioFormat !== song.audioFormat) {
              if (cancelled) return;
              setPrefetchingKey(song.canonicalKey);
              try {
                const blobs = await downloadAllStemsParallel(song);
                if (cancelled) return;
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
              } catch {
                // Retry on next cycle or when song begins playing
              } finally {
                if (!cancelled) setPrefetchingKey(null);
              }
            }

            // Pass 2: Pre-decode queued[0] into RAM ONLY on high-memory desktop devices!
            if (
              profile.allowRamPredecode &&
              !cancelled &&
              item.id === upcomingSlice[0]?.id &&
              engineRef.current &&
              (preloadedNextRef.current?.canonicalKey !== song.canonicalKey ||
                preloadedNextRef.current?.audioFormat !== song.audioFormat)
            ) {
              const cachedNext = await karaokeCache.get(song.canonicalKey);
              if (cachedNext && !cancelled && engineRef.current) {
                try {
                  const buffers = await engineRef.current.decodeBlobsToBuffers(cachedNext.stems, {
                    sequential: profile.decodeSequential,
                  });
                  if (!cancelled) {
                    preloadedNextRef.current = {
                      canonicalKey: song.canonicalKey,
                      audioFormat: cachedNext.audioFormat,
                      buffers,
                      originalVocalsBlob: cachedNext.stems.vocals,
                      lyricsSynced: cachedNext.lyricsSynced || [],
                    };
                    setPreloadedReadyKey(song.canonicalKey);
                  }
                } catch {
                  // Fallback to decoding on track start if AudioContext is still suspended
                }
              }
            }
          }
        } finally {
          prefetchInFlightRef.current = false;
        }
      })();
    }, 700);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    queued,
    playing?.id,
    isLoadingStems,
    room,
    getDeviceProfile,
    downloadAllStemsParallel,
    fetchSubtitlesForSong,
    refreshCacheStats,
  ]);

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
            'ส่งแยก 5 แทร็กแล้ว (~35–60 วิ เสร็จแล้วจะสลับให้อัตโนมัติ)'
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

  // Primitive keys for serialized Track Switch (Effect 1) & Stem Loader (Effect 4) — prevents object-identity re-runs!
  const playingSongRecord = playing ? (playing.song as SongRecord) : null;
  const playingId = playing?.id ?? null;
  const playingMode = playing?.mode ?? null;
  const playingSongId = playingSongRecord?.id ?? null;
  const playingCanonicalKey = playingSongRecord?.canonicalKey ?? null;
  const playingAudioFormat = playingSongRecord?.audioFormat ?? null;
  const playingBackingMeta =
    playingSongRecord && playingAudioFormat
      ? playingSongRecord.driveFiles?.formats?.[playingAudioFormat]?.backing_vocals ??
        playingSongRecord.driveFiles?.backing_vocals
      : undefined;
  const playingBackingKey = playingBackingMeta
    ? playingBackingMeta.fileId || (playingBackingMeta.localOnly ? 'local' : '')
    : '';
  const playingHasRemoteStems = Boolean(
    playingSongRecord &&
      playingSongRecord.status === 'ready' &&
      (playingSongRecord.driveFiles?.vocals?.fileId ||
        playingSongRecord.driveFiles?.localCached ||
        playingSongRecord.driveFiles?.vocals?.localOnly)
  );
  const roomQuotaMb = room?.settings.indexedDbQuotaMb ?? 5120;

  // 1) Track switch effect: ONLY resets timeline/engine when switching to a DIFFERENT queue item!
  //    Stores pendingUnloadPromiseRef so Effect 4 awaits unload cleanly (ZERO race condition!).
  useEffect(() => {
    const currentPlaying = playingRef.current;
    if (!playingId || !currentPlaying) {
      activeQueueItemIdRef.current = null;
      loadedStemsKeyRef.current = null;
      loadingStemsKeyRef.current = null;
      return;
    }
    if (activeQueueItemIdRef.current === playingId) return;
    activeQueueItemIdRef.current = playingId;
    loadedStemsKeyRef.current = null;
    loadingStemsKeyRef.current = null;
    backingUpgradedKeyRef.current = null;
    fetchedSubtitlesKeyRef.current = null;
    originalVocalsBlobRef.current = null;
    voiceVocalBlobsRef.current.clear();
    voiceFetchInFlightRef.current.clear();
    voiceSwapSeqRef.current += 1;
    setActiveVoiceId(null);
    setLoadingVoiceId(null);

    const song = currentPlaying.song as SongRecord;
    const hasInlineLyrics = Boolean(song.lyricsSynced && song.lyricsSynced.length > 0);
    const hasServerSubtitles = Boolean(
      hasInlineLyrics ||
        song.driveFiles?.subtitles?.updatedAt ||
        (song.status === 'ready' && song.lyricsSource && song.lyricsSource !== 'none')
    );

    setStageTitle(song.title);
    setStageArtist(song.artist);
    setStageYoutubeId(song.youtubeId);
    setStageMode(currentPlaying.mode);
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
    clockStore.setTime(0);
    setDurationSec(song.durationSec || 0);
    setIsPlaying(false);
    setEngineLoaded(false);
    setAudioUnlockNeeded(false);

    if (autoPlayNextRef.current) {
      setAutoPlayRequestId((n) => n + 1);
    }

    if (engineRef.current) {
      const unloadPromise = engineRef.current
        .unload()
        .then(() => {
          syncEngineSnapshot();
        })
        .catch(() => {});
      pendingUnloadPromiseRef.current = unloadPromise;
    } else {
      pendingUnloadPromiseRef.current = null;
    }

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

    if (currentPlaying.mode === 'karaoke_direct') {
      autoPlayNextRef.current = false;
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
          if (activeQueueItemIdRef.current !== playingId) return;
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
  }, [playingId, clockStore, showToast, syncEngineSnapshot]);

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

  // 3) Auto-dispatch currently playing AND upcoming queued (#1..#3) pending stem_ai songs to GPU Workers ahead of time!
  //    Supports N online PCs (2, 3, 4, 5+): dispatches up to idleCount songs in parallel!
  useEffect(() => {
    if (!workerStatus?.homePc.online) return;
    const maxParallel = Math.max(1, Math.min(3, workerStatus.homePc.idleCount ?? 1));
    const candidates: QueueItem[] = [];
    if (playing) candidates.push(playing);
    candidates.push(...queued.slice(0, 3));

    let dispatched = 0;
    for (const item of candidates) {
      if (item.id.startsWith('opt_')) continue;
      if (item.mode !== 'stem_ai') continue;
      const song = item.song as SongRecord;
      if (
        song.status === 'pending' &&
        song.sourceType === 'youtube' &&
        !autoDispatchedSongIdsRef.current.has(song.id)
      ) {
        autoDispatchedSongIdsRef.current.add(song.id);
        void handleTriggerAiSeparation(song);
        dispatched += 1;
        if (dispatched >= maxParallel) break;
      }
    }
  }, [
    playing,
    queued,
    workerStatus?.homePc.online,
    workerStatus?.homePc.idleCount,
    handleTriggerAiSeparation,
  ]);

  // 4) Zero-Stutter 4-Stem Loader & Crossfade Mid-Song Handoff
  //    Serialized with Effect 1 unload() + depends strictly on primitive keys (NEVER on `playing` object or `stageLyrics.length`!)
  //    Priority: RAM Pre-Decoded Buffers (<80ms) -> IndexedDB -> Parallel Proxy Download
  useEffect(() => {
    const currentPlaying = playingRef.current;
    if (
      !playingId ||
      playingMode !== 'stem_ai' ||
      !playingSongId ||
      !playingCanonicalKey ||
      !playingAudioFormat ||
      !currentPlaying
    ) {
      return;
    }

    const stemsKey = `${playingId}:${playingCanonicalKey}:${playingAudioFormat}`;
    if (loadedStemsKeyRef.current === stemsKey || loadingStemsKeyRef.current === stemsKey) {
      return;
    }
    // Synchronously lock BEFORE first await so overlapping loads cannot start
    loadingStemsKeyRef.current = stemsKey;

    const song = currentPlaying.song as SongRecord;
    const profile = getDeviceProfile();
    let cancelled = false;

    const finalizeSmoothActivation = async (
      formatLabel: string,
      sourceKind: 'ram' | 'cache' | 'network'
    ) => {
      const eng = engineRef.current;
      if (!eng || cancelled || activeQueueItemIdRef.current !== playingId) return;

      loadedStemsKeyRef.current = stemsKey;
      loadingStemsKeyRef.current = null;

      // CRITICAL: Sample FRESH YouTube timestamp AFTER decoding & AudioWorklets are 100% ready!
      const liveYtPos = stageRef.current?.ytGetCurrentTime() ?? 0;
      const shouldStart = isPlayingRef.current || liveYtPos > 0.15 || autoPlayNextRef.current;
      autoPlayNextRef.current = false;

      let started = false;
      if (shouldStart) {
        const isMidSong = liveYtPos > 0.3;
        if (isMidSong) {
          stageRef.current?.ytFadeOutAndMute(profile.isMobileOrTablet ? 0 : 170);
          const res = await eng.playSmoothHandoff(
            () => stageRef.current?.ytGetCurrentTime() ?? clockStore.getSnapshot().currentTimeSec,
            profile.isMobileOrTablet ? 80 : 190
          );
          started = res.started;
        } else {
          stageRef.current?.ytFadeOutAndMute(0);
          const res = await eng.playSmoothHandoff(
            () => stageRef.current?.ytGetCurrentTime() ?? liveYtPos,
            70
          );
          started = res.started;
        }
      } else if (liveYtPos > 0.05) {
        await eng.seek(liveYtPos);
      }

      syncEngineSnapshot();

      if (shouldStart && !started && eng.getState().audioContextState !== 'running') {
        setAudioUnlockNeeded(true);
        showToast('แยก 5 แทร็กเสร็จแล้ว! กดปุ่มเปิดเสียง 5 แทร็กด้านล่างเพื่อเริ่มปรับเสียง');
      } else {
        setAudioUnlockNeeded(false);
        showToast(
          sourceKind === 'ram'
            ? `เปิด 5 แทร็กทันทีแบบไร้สะดุด (${formatLabel})`
            : sourceKind === 'cache'
              ? `เปิด 5 แทร็กจากแคชในเครื่อง (${formatLabel})`
              : `แยก 5 แทร็กเสร็จแล้ว — สลับเสียงแบบ Smooth Crossfade (${formatLabel})`
        );
      }
    };

    void (async () => {
      try {
        // Coordinate strictly after any in-flight unload() from Effect 1
        if (pendingUnloadPromiseRef.current) {
          await pendingUnloadPromiseRef.current;
        }
        if (cancelled || activeQueueItemIdRef.current !== playingId || !engineRef.current) {
          if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
          return;
        }

        // Fast Path A: Instant RAM Pre-Decoded Hit (<80ms, zero decode stall!)
        const preloaded = preloadedNextRef.current;
        if (
          preloaded &&
          preloaded.canonicalKey === playingCanonicalKey &&
          preloaded.audioFormat === playingAudioFormat
        ) {
          preloadedNextRef.current = null;
          setPreloadedReadyKey(null);
          if (
            (!song.lyricsSynced || song.lyricsSynced.length === 0) &&
            preloaded.lyricsSynced.length > 0 &&
            stageLyricsRef.current.length === 0
          ) {
            setStageLyrics(preloaded.lyricsSynced);
          }
          originalVocalsBlobRef.current = preloaded.originalVocalsBlob;
          await engineRef.current.loadBuffers(preloaded.buffers);
          if (cancelled || activeQueueItemIdRef.current !== playingId) {
            if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
            return;
          }
          await finalizeSmoothActivation(preloaded.audioFormat.toUpperCase(), 'ram');
          return;
        }

        // Fast Path B: IndexedDB Cache Hit (zero network! Re-fetches if song gained a new backing_vocals track)
        const cached = await karaokeCache.get(playingCanonicalKey);
        const serverHasBacking = Boolean(
          song.driveFiles?.formats?.[playingAudioFormat]?.backing_vocals ||
            song.driveFiles?.backing_vocals
        );
        const cacheHasBacking = Boolean(cached?.stems?.backing_vocals);
        if (
          cached &&
          cached.audioFormat === playingAudioFormat &&
          (!serverHasBacking || cacheHasBacking) &&
          !cancelled &&
          activeQueueItemIdRef.current === playingId &&
          engineRef.current
        ) {
          if (
            (!song.lyricsSynced || song.lyricsSynced.length === 0) &&
            cached.lyricsSynced.length > 0 &&
            stageLyricsRef.current.length === 0
          ) {
            setStageLyrics(cached.lyricsSynced);
          }
          originalVocalsBlobRef.current = cached.stems.vocals;
          await engineRef.current.loadBlobs(cached.stems, {
            sequential: profile.decodeSequential,
          });
          if (cancelled || activeQueueItemIdRef.current !== playingId) {
            if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
            return;
          }
          await finalizeSmoothActivation(cached.audioFormat.toUpperCase(), 'cache');
          return;
        }

        if (!playingHasRemoteStems || !engineRef.current) {
          // Stems aren't ready on server yet — release lock so we run once playingHasRemoteStems flips true
          if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
          return;
        }

        // Path C: Parallel 4-Stem Download -> Cache -> Smooth Crossfade Handoff
        setIsLoadingStems(true);
        showToast(`กำลังโหลด 5 แทร็ก (${playingAudioFormat.toUpperCase()}) แบบขนาน...`);
        const blobs = await downloadAllStemsParallel(song);
        if (cancelled || activeQueueItemIdRef.current !== playingId) {
          if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
          return;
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
          roomQuotaMb
        );
        await refreshCacheStats();
        if (cancelled || activeQueueItemIdRef.current !== playingId || !engineRef.current) {
          if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
          return;
        }

        originalVocalsBlobRef.current = blobs.vocals;
        await engineRef.current.loadBlobs(blobs, {
          sequential: profile.decodeSequential,
        });
        if (cancelled || activeQueueItemIdRef.current !== playingId) {
          if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
          return;
        }
        await finalizeSmoothActivation(playingAudioFormat.toUpperCase(), 'network');
      } catch (err) {
        if (loadingStemsKeyRef.current === stemsKey) loadingStemsKeyRef.current = null;
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : 'โหลดไฟล์ 5 แทร็กไม่สำเร็จ');
        }
      } finally {
        if (!cancelled) setIsLoadingStems(false);
      }
    })();

    return () => {
      cancelled = true;
      if (loadingStemsKeyRef.current === stemsKey) {
        loadingStemsKeyRef.current = null;
      }
    };
  }, [
    playingId,
    playingMode,
    playingSongId,
    playingCanonicalKey,
    playingAudioFormat,
    playingHasRemoteStems,
    roomQuotaMb,
    clockStore,
    getDeviceProfile,
    downloadAllStemsParallel,
    fetchSubtitlesForSong,
    refreshCacheStats,
    showToast,
    syncEngineSnapshot,
  ]);

  // 4.5) Hot-upgrade a playing 4-stem song to 5-stem live when RVC splits & promotes `backing_vocals`
  useEffect(() => {
    if (
      !playingId ||
      !playingCanonicalKey ||
      !playingAudioFormat ||
      !playingBackingKey ||
      !engineLoaded ||
      hasBackingVocalLoaded ||
      !engineRef.current
    ) {
      return;
    }
    const upKey = `${playingId}:${playingCanonicalKey}:${playingAudioFormat}:${playingBackingKey}`;
    if (backingUpgradedKeyRef.current === upKey) return;
    backingUpgradedKeyRef.current = upKey;

    const song = playingRef.current?.song as SongRecord | undefined;
    if (!song) return;
    const fmtMap = song.driveFiles?.formats?.[playingAudioFormat];
    const backingMeta = fmtMap?.backing_vocals ?? song.driveFiles?.backing_vocals;
    const vocalsMeta = fmtMap?.vocals ?? song.driveFiles?.vocals;
    let cancelled = false;

    void (async () => {
      try {
        const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
        const backingBlob = await adapter.downloadStemViaProxy(
          {
            canonicalKey: playingCanonicalKey,
            format: playingAudioFormat,
            stem: 'backing_vocals',
            fileId: backingMeta?.fileId || undefined,
          },
          hostToken
        );
        if (cancelled || activeQueueItemIdRef.current !== playingId || !engineRef.current) return;

        await engineRef.current.setBackingVocalBlob(backingBlob);
        const stemPatch: Partial<Record<StemName | 'backing_vocals', Blob>> = {
          backing_vocals: backingBlob,
        };

        // Also refresh lead-only `vocals` stem so original vocals doesn't double the backing track
        if (song.driveFiles?.leadSplitDone) {
          try {
            const cleanLeadBlob = await adapter.downloadStemViaProxy(
              {
                canonicalKey: playingCanonicalKey,
                format: playingAudioFormat,
                stem: 'vocals',
                fileId: vocalsMeta?.fileId || undefined,
              },
              hostToken
            );
            if (!cancelled && activeQueueItemIdRef.current === playingId && engineRef.current) {
              originalVocalsBlobRef.current = cleanLeadBlob;
              await engineRef.current.replaceStemBlob('vocals', cleanLeadBlob);
              stemPatch.vocals = cleanLeadBlob;
            }
          } catch {
            // Keep existing vocals buffer if clean lead isn't available yet
          }
        }

        await karaokeCache.updateStems(playingCanonicalKey, stemPatch);
        if (!cancelled && activeQueueItemIdRef.current === playingId) {
          syncEngineSnapshot();
          showToast('แยกแทร็กเสียงคอรัส (BACKING) เพิ่มเข้ามิกเซอร์แล้ว!');
        }
      } catch {
        if (backingUpgradedKeyRef.current === upKey) {
          backingUpgradedKeyRef.current = null;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    playingId,
    playingCanonicalKey,
    playingAudioFormat,
    playingBackingKey,
    engineLoaded,
    hasBackingVocalLoaded,
    roomCode,
    hostToken,
    syncEngineSnapshot,
    showToast,
  ]);

  const handleUpdateSettings = useCallback(
    async (patch: Partial<RoomSettings>) => {
      setRoom((prev) =>
        prev ? { ...prev, settings: { ...prev.settings, ...patch } } : prev
      );
      await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostToken, settings: patch }),
      });
    },
    [roomCode, hostToken]
  );

  const handleQueueAction = useCallback(
    async (
      action: 'play_next' | 'move_up' | 'move_down' | 'set_playing' | 'remove' | 'reprocess_format',
      queueItemId: string
    ) => {
      if (queueItemId.startsWith('opt_')) return;

      let prevQueuedSnapshot: QueueItem[] = [];
      const prevWishlistCountSnapshot = wishlistCount;

      if (action === 'set_playing') {
        autoPlayNextRef.current = true;
      } else if (action === 'remove') {
        pendingDeletedIdsRef.current.add(queueItemId);
        setQueued((prev) => {
          prevQueuedSnapshot = prev;
          return prev.filter((item) => item.id !== queueItemId);
        });
        setWishlistCount((c) => c + 1);
      } else if (action === 'move_up' || action === 'move_down') {
        setQueued((prev) => {
          prevQueuedSnapshot = prev;
          const idx = prev.findIndex((item) => item.id === queueItemId);
          const swapIdx = action === 'move_up' ? idx - 1 : idx + 1;
          if (idx < 0 || swapIdx < 0 || swapIdx >= prev.length) return prev;
          const next = [...prev];
          const a = next[idx];
          const b = next[swapIdx];
          next[idx] = { ...b, position: a.position };
          next[swapIdx] = { ...a, position: b.position };
          return next;
        });
      } else if (action === 'play_next') {
        setQueued((prev) => {
          prevQueuedSnapshot = prev;
          const idx = prev.findIndex((item) => item.id === queueItemId);
          if (idx <= 0) return prev;
          const target = prev[idx];
          const topPos = prev[0].position;
          const rest = prev.filter((item) => item.id !== queueItemId);
          return [{ ...target, position: topPos - 10 }, ...rest];
        });
      }

      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(hostToken ? { 'x-host-token': hostToken } : {}),
          },
          body: JSON.stringify({
            action,
            queueItemId,
            hostToken,
            audioFormat: room?.settings.audioFormat,
            replaceExisting: room?.settings.replaceExistingFormat ?? true,
          }),
        });

        const payload = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          playing?: QueueItem | null;
          queued?: QueueItem[];
          wishlistCount?: number;
          wishlist?: QueueItem[];
        };

        if (!res.ok) {
          if (prevQueuedSnapshot.length > 0 || action === 'remove') {
            setQueued(prevQueuedSnapshot);
            setWishlistCount(prevWishlistCountSnapshot);
          }
          showToast(payload.error || 'อัปเดตคิวไม่สำเร็จ — กรุณารีเฟรชหน้าเว็บ');
          return;
        }

        lastQueueFingerprintRef.current = '';
        if (action === 'remove') {
          pendingDeletedIdsRef.current.delete(queueItemId);
          showToast('ลบเพลงออกจากคิวแล้ว');
        }

        if (Array.isArray(payload.queued)) {
          const filteredServer = payload.queued.filter(
            (item) => !pendingDeletedIdsRef.current.has(item.id)
          );
          if (pendingOptimisticItemsRef.current.size > 0) {
            const serverKeys = new Set<string>();
            if (payload.playing) serverKeys.add(payload.playing.song.canonicalKey);
            for (const item of filteredServer) serverKeys.add(item.song.canonicalKey);
            const remainingOpt: QueueItem[] = [];
            for (const opt of pendingOptimisticItemsRef.current.values()) {
              if (!serverKeys.has(opt.song.canonicalKey)) remainingOpt.push(opt);
            }
            setQueued(
              remainingOpt.length > 0
                ? [...filteredServer, ...remainingOpt].sort((a, b) => a.position - b.position)
                : filteredServer
            );
          } else {
            setQueued(filteredServer);
          }
          if (payload.playing !== undefined) setPlaying(payload.playing);
          if (typeof payload.wishlistCount === 'number') setWishlistCount(payload.wishlistCount);
          if (Array.isArray(payload.wishlist)) setWishlist(payload.wishlist);
        } else {
          void fetchHostQueue(true);
        }
      } catch {
        if (prevQueuedSnapshot.length > 0 || action === 'remove') {
          setQueued(prevQueuedSnapshot);
          setWishlistCount(prevWishlistCountSnapshot);
        }
        showToast('เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ กรุณาลองใหม่');
      } finally {
        if (action === 'remove') {
          pendingDeletedIdsRef.current.delete(queueItemId);
        }
      }
    },
    [
      roomCode,
      hostToken,
      wishlistCount,
      room?.settings.audioFormat,
      room?.settings.replaceExistingFormat,
      showToast,
      fetchHostQueue,
    ]
  );

  const fetchVoiceCoverBlob = useCallback(
    async (
      song: SongRecord,
      coverKey: string
    ): Promise<{ blob: Blob; fromCache: boolean }> => {
      const memBlob = voiceVocalBlobsRef.current.get(coverKey);
      if (memBlob) {
        return { blob: memBlob, fromCache: true };
      }

      const cover = song.driveFiles?.voiceCovers?.[coverKey];
      const expectedFormat: AudioFormat = cover?.audioFormat || song.audioFormat || 'flac';
      const idbBlob = await karaokeCache.getVoiceCover(
        song.canonicalKey,
        coverKey,
        expectedFormat
      );
      if (idbBlob) {
        voiceVocalBlobsRef.current.set(coverKey, idbBlob);
        return { blob: idbBlob, fromCache: true };
      }

      const inFlightKey = `${song.canonicalKey}::${coverKey}::${expectedFormat}`;
      let inflight = voiceFetchInFlightRef.current.get(inFlightKey);
      if (!inflight) {
        const adapter = new GoogleDriveGasAdapter(roomCode, hostToken);
        inflight = adapter
          .downloadStemViaProxy(
            {
              canonicalKey: song.canonicalKey,
              format: expectedFormat,
              stem: 'vocals',
              voiceId: coverKey,
              fileId: cover?.fileId || undefined,
            },
            hostToken
          )
          .then((downloaded) => {
            voiceVocalBlobsRef.current.set(coverKey, downloaded);
            void karaokeCache.putVoiceCover(
              song.canonicalKey,
              coverKey,
              downloaded,
              expectedFormat
            );
            return downloaded;
          })
          .finally(() => {
            voiceFetchInFlightRef.current.delete(inFlightKey);
          });
        voiceFetchInFlightRef.current.set(inFlightKey, inflight);
      }

      const blob = await inflight;
      return { blob, fromCache: false };
    },
    [roomCode, hostToken]
  );

  const handleSelectVoice = useCallback(
    async (voiceId: string | null) => {
      const eng = engineRef.current;
      const song = playing ? (playing.song as SongRecord) : null;
      if (!eng || !song || !engineLoaded) return;

      const seq = ++voiceSwapSeqRef.current;
      setIsSwappingVoice(true);
      setLoadingVoiceId(voiceId);

      let slowToastTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        if (voiceId === null) {
          await eng.clearAiVocal();
          if (seq !== voiceSwapSeqRef.current) return;
          if (eng.getState().levels.vocals === 0) {
            eng.setStemLevel('vocals', 100);
          }
          setActiveVoiceId(null);
          syncEngineSnapshot();
          showToast('ปิดแทร็กเสียงโคลน AI แล้ว');
          return;
        }

        const cover = song.driveFiles?.voiceCovers?.[voiceId];
        const verTag = cover?.version ? ` v${cover.version}` : '';
        const displayLabel = `${cover?.voiceName || voiceId}${verTag}`;

        if (!voiceVocalBlobsRef.current.has(voiceId)) {
          slowToastTimer = setTimeout(() => {
            if (seq === voiceSwapSeqRef.current) {
              showToast(`กำลังโหลดเสียงโคลน "${displayLabel}" เข้าแทร็ก 5...`);
            }
          }, 350);
        }

        const { blob } = await fetchVoiceCoverBlob(song, voiceId);
        if (seq !== voiceSwapSeqRef.current) return;

        await eng.setAiVocalBlob(blob);
        if (seq !== voiceSwapSeqRef.current) return;

        if (slowToastTimer) {
          clearTimeout(slowToastTimer);
          slowToastTimer = null;
        }
        setActiveVoiceId(voiceId);
        syncEngineSnapshot();
        showToast(
          `โหลดแทร็กเสียง "${displayLabel}" แล้ว! ปรับร้องคู่กับศิลปิน หรือกด "เสียง AI เดี่ยว" ได้เลย`
        );
      } catch (err) {
        if (seq === voiceSwapSeqRef.current) {
          showToast(err instanceof Error ? err.message : 'โหลดแทร็กเสียง AI ไม่สำเร็จ');
        }
      } finally {
        if (slowToastTimer) clearTimeout(slowToastTimer);
        if (seq === voiceSwapSeqRef.current) {
          setIsSwappingVoice(false);
          setLoadingVoiceId(null);
        }
      }
    },
    [playing, engineLoaded, fetchVoiceCoverBlob, syncEngineSnapshot, showToast]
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
      void karaokeCache.deleteVoiceCover(song.canonicalKey, coverKey);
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
  const sortedVoiceCovers: VoiceCoverFile[] = useMemo(
    () =>
      playingSongRecord?.driveFiles?.voiceCovers
        ? Object.entries(playingSongRecord.driveFiles.voiceCovers)
            .map(([k, v]) => ({ ...v, coverId: v.coverId || k, version: v.version ?? 1 }))
            .sort((a, b) => {
              const nameCmp = (a.voiceName || '').localeCompare(b.voiceName || '');
              if (nameCmp !== 0) return nameCmp;
              return (a.version ?? 1) - (b.version ?? 1);
            })
        : [],
    [playingSongRecord?.driveFiles?.voiceCovers]
  );

  // Silent background prefetch for existing cloned voice covers of the playing song
  // Runs 600ms AFTER the 4 base stems finish loading so initial playback has 100% priority
  useEffect(() => {
    if (
      !engineLoaded ||
      stageMode !== 'stem_ai' ||
      !playingSongRecord ||
      sortedVoiceCovers.length === 0
    ) {
      return;
    }

    let cancelled = false;
    const song = playingSongRecord;
    const profile = getDeviceProfile();
    const maxCoversToPrefetch = profile.lowMemory ? 1 : 2;
    const targets = sortedVoiceCovers.slice(0, maxCoversToPrefetch);

    const timer = setTimeout(() => {
      void (async () => {
        for (const cov of targets) {
          if (cancelled || activeQueueItemIdRef.current !== playingId) return;
          const covKey = getVoiceCoverKey(cov);
          if (voiceVocalBlobsRef.current.has(covKey)) continue;
          try {
            await fetchVoiceCoverBlob(song, covKey);
          } catch {
            // Non-fatal background prefetch; clicking will retry cleanly
          }
        }
      })();
    }, 600);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    engineLoaded,
    stageMode,
    playingId,
    playingSongId,
    playingSongRecord,
    sortedVoiceCovers,
    getDeviceProfile,
    fetchVoiceCoverBlob,
  ]);

  // Auto-load newly converted AI voice cover onto Track 5 the instant GTX 1060 finishes!
  useEffect(() => {
    if (
      !pendingVoiceCover ||
      !engineLoaded ||
      !playingSongId ||
      pendingVoiceCover.songId !== playingSongId
    ) {
      return;
    }
    const coversMap = playingSongRecord?.driveFiles?.voiceCovers;
    if (coversMap && coversMap[pendingVoiceCover.coverId]) {
      const targetCoverId = pendingVoiceCover.coverId;
      setPendingVoiceCover(null);
      void handleSelectVoice(targetCoverId);
    }
  }, [
    pendingVoiceCover,
    playingSongId,
    playingSongRecord?.driveFiles?.voiceCovers,
    engineLoaded,
    handleSelectVoice,
  ]);

  const handlePlayPause = useCallback(() => {
    if (engineLoaded && stageMode === 'stem_ai') {
      const eng = engineRef.current;
      if (!eng) return;
      if (isPlaying) {
        void eng.pause().then(() => {
          setAudioUnlockNeeded(false);
          syncEngineSnapshot();
        });
      } else {
        // Synchronously unlock AudioContext inside user tap/click gesture (iOS/iPadOS Safari)
        void eng.unlockAudio();
        void eng.play().then((started) => {
          setAudioUnlockNeeded(!started);
          syncEngineSnapshot();
        });
      }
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
      clockStore.setTime(target);
      if (engineLoaded && stageMode === 'stem_ai') {
        void engineRef.current?.seek(target).then(syncEngineSnapshot);
      }
      if (stageYoutubeId) {
        stageRef.current?.ytSeek(target);
      }
    },
    [clockStore, engineLoaded, stageMode, stageYoutubeId, syncEngineSnapshot]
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
    const next = Math.round(
      (stageLyrics[0].start - clockStore.getSnapshot().currentTimeSec) * 1000
    );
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
    clockStore,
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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const saved = window.localStorage.getItem('bandbox_host_requester_v1');
    if (saved) setRequestedBy(saved);
  }, []);

  const handleRequestedByChange = useCallback((name: string) => {
    setRequestedBy(name);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('bandbox_host_requester_v1', name);
      } catch {
        // ignore
      }
    }
  }, []);

  const handleAddSongInternal = useCallback(
    async (payload: SongSubmitPayload): Promise<{ startedPlaying: boolean }> => {
      // Unlock Web Audio synchronously inside user tap/click gesture so first song plays immediately on iPad/Chrome
      void engineRef.current?.unlockAudio();
      const wasIdle = !playingRef.current;

      // 0ms Optimistic Insert: song jumps straight into QueuePanel immediately (no spinner in search!)
      const canonical = canonicalizeSource(payload.sourceInput);
      const tempId = `opt_${++optimisticSeqRef.current}_${Date.now()}`;
      const nowIso = new Date().toISOString();
      const optSong: SongRecord = {
        id: tempId,
        canonicalKey: canonical.canonicalKey,
        sourceUrl: canonical.sourceUrl,
        sourceType: canonical.youtubeId ? 'youtube' : 'upload',
        youtubeId: canonical.youtubeId,
        title: payload.title?.trim() || payload.sourceInput.trim(),
        artist: payload.artist?.trim() || '',
        durationSec: payload.durationSec ?? 0,
        thumbnailUrl: payload.thumbnailUrl ?? canonical.thumbnailUrl,
        isKaraokeDirect: payload.modeOverride === 'karaoke_direct',
        audioFormat: payload.audioFormatOverride,
        driveFiles: {},
        lyricsSynced: [],
        lyricsSource: 'none',
        status: payload.modeOverride === 'karaoke_direct' ? 'ready' : 'pending',
        processingTier: payload.modeOverride === 'karaoke_direct' ? 'direct' : null,
        errorMessage: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const optItemBase: QueueItem = {
        id: tempId,
        roomId: room?.id || roomCode,
        songId: tempId,
        position: 0,
        requestedBy: (payload.requestedBy || requestedBy || 'Host').slice(0, 40),
        requestedDeviceId: null,
        isPriorityJump: false,
        mode: payload.modeOverride,
        status: 'queued',
        createdAt: nowIso,
        song: optSong,
      };

      setQueued((prev) => {
        const position =
          payload.playNext && prev.length > 0
            ? prev[0].position - 10
            : prev.reduce((maxP, item) => Math.max(maxP, item.position), 0) + 100;
        const optItem: QueueItem = { ...optItemBase, position };
        pendingOptimisticItemsRef.current.set(tempId, optItem);
        return [...prev, optItem].sort((a, b) => a.position - b.position);
      });

      if (wasIdle) {
        autoPlayNextRef.current = true;
        setSearchViewOpen(false);
      }

      try {
        const { thumbnailUrl: _thumb, ...requestPayload } = payload;
        void _thumb;
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomCode)}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...requestPayload, hostToken }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error || 'เพิ่มเพลงไม่สำเร็จ');
        }
        const added = (await res.json()) as {
          queueItem?: QueueItem;
          deduplicatedCacheHit?: boolean;
          enqueuedLane?: 1 | 2 | null;
        };

        pendingOptimisticItemsRef.current.delete(tempId);
        lastQueueFingerprintRef.current = '';

        const startedPlaying = wasIdle || added.queueItem?.status === 'playing';
        if (added.queueItem) {
          const realItem = added.queueItem;
          if (realItem.status === 'playing') {
            autoPlayNextRef.current = true;
            setSearchViewOpen(false);
            setQueued((prev) => prev.filter((item) => item.id !== tempId && item.id !== realItem.id));
            setPlaying(realItem);
          } else {
            setQueued((prev) => {
              const cleaned = prev.filter((item) => item.id !== tempId && item.id !== realItem.id);
              return [...cleaned, realItem].sort((a, b) => a.position - b.position);
            });
          }
        } else {
          setQueued((prev) => prev.filter((item) => item.id !== tempId));
          void fetchHostQueue(true);
        }

        if (startedPlaying) {
          showToast(
            added.deduplicatedCacheHit
              ? 'เจอเพลงในคลังแล้ว — เริ่มเล่นทันที!'
              : added.enqueuedLane === 1
                ? 'เริ่มเล่นทันที และส่งเข้า Lane 1 แยกเสียงพื้นหลังแล้ว'
                : 'เริ่มเล่นเพลงแรกทันที!'
          );
        } else {
          showToast(
            added.deduplicatedCacheHit
              ? 'เจอเพลงในคลังแล้ว — ข้ามการประมวลผล AI!'
              : added.enqueuedLane === 1
                ? 'ส่งเข้า Lane 1 ด่วนแล้ว'
                : 'เพิ่มเข้าคิวเรียบร้อย'
          );
        }
        return { startedPlaying };
      } catch (err) {
        pendingOptimisticItemsRef.current.delete(tempId);
        setQueued((prev) => prev.filter((item) => item.id !== tempId));
        showToast(err instanceof Error ? err.message : 'เพิ่มเพลงไม่สำเร็จ');
        throw err;
      }
    },
    [room?.id, roomCode, hostToken, requestedBy, showToast, fetchHostQueue]
  );

  const handleAddSongSubmit = useCallback(
    async (payload: SongSubmitPayload): Promise<void> => {
      await handleAddSongInternal(payload);
    },
    [handleAddSongInternal]
  );

  const openInlineSearch = useCallback((q?: string) => {
    setSubmittedSearchQuery(typeof q === 'string' ? q : '');
    setSearchViewOpen(true);
  }, []);

  const closeInlineSearch = useCallback(() => {
    setSearchViewOpen(false);
  }, []);

  const focusSearchFromQueue = useCallback(() => {
    setSubmittedSearchQuery('');
    setSearchViewOpen(true);
    setSearchFocusSignal((n) => n + 1);
  }, []);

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

  // Memoized callbacks & prop bags so React.memo prevents wasted re-renders across Stage/Mixer/Queue/Controls
  const handleLevelChange = useCallback((stem: MixerChannelName, val: number) => {
    engineRef.current?.setStemLevel(stem, val);
    setLevels((prev) => ({ ...prev, [stem]: val }));
  }, []);

  const handleToggleMute = useCallback(
    (stem: MixerChannelName) => {
      engineRef.current?.toggleMute(stem);
      syncEngineSnapshot();
    },
    [syncEngineSnapshot]
  );

  const handleToggleSolo = useCallback(
    (stem: MixerChannelName) => {
      engineRef.current?.toggleSolo(stem);
      syncEngineSnapshot();
    },
    [syncEngineSnapshot]
  );

  const handlePitchChange = useCallback(
    (semi: number) => {
      setPitchSemitones(semi);
      void engineRef.current?.setPitch(semi).then(syncEngineSnapshot);
    },
    [syncEngineSnapshot]
  );

  const handleTempoChange = useCallback(
    (rate: number) => {
      setTempoRate(rate);
      void engineRef.current?.setTempo(rate).then(syncEngineSnapshot);
    },
    [syncEngineSnapshot]
  );

  const handleToggleLockDrumsPitch = useCallback(() => {
    setLockDrumsPitch((prev) => {
      const next = !prev;
      void engineRef.current?.setLockDrumsPitch(next).then(syncEngineSnapshot);
      return next;
    });
  }, [syncEngineSnapshot]);

  const handleResetAllMixer = useCallback(() => {
    void engineRef.current?.resetAll().then(syncEngineSnapshot);
  }, [syncEngineSnapshot]);

  const handleSkipNextSync = useCallback(() => {
    void handleSkipNext();
  }, [handleSkipNext]);

  const handleSkipMvIntro = useCallback(() => {
    if (mvIntroEndSec > 0) handleSeek(mvIntroEndSec);
  }, [mvIntroEndSec, handleSeek]);

  const handleExternalDuration = useCallback(
    (dur: number) => {
      if (!engineLoaded || stageMode === 'karaoke_direct') {
        if (dur > 0) setDurationSec(dur);
      }
    },
    [engineLoaded, stageMode]
  );

  const handleExternalPlayStateChange = useCallback(
    (playingNow: boolean) => {
      if (!engineLoaded || stageMode === 'karaoke_direct') {
        setIsPlaying(playingNow);
      }
    },
    [engineLoaded, stageMode]
  );

  const handlePlayQueueItem = useCallback(
    (id: string) => {
      void handleQueueAction('set_playing', id);
    },
    [handleQueueAction]
  );

  const handlePlayNextQueueItem = useCallback(
    (id: string) => {
      void handleQueueAction('play_next', id);
    },
    [handleQueueAction]
  );

  const handleMoveQueueItem = useCallback(
    (id: string, dir: 'move_up' | 'move_down') => {
      void handleQueueAction(dir, id);
    },
    [handleQueueAction]
  );

  const handleRemoveQueueItem = useCallback(
    (id: string) => {
      void handleQueueAction('remove', id);
    },
    [handleQueueAction]
  );

  const handleReprocessQueueItem = useCallback(
    (id: string) => {
      void handleQueueAction('reprocess_format', id);
    },
    [handleQueueAction]
  );

  const handleSelectVoiceSync = useCallback(
    (vid: string | null) => {
      void handleSelectVoice(vid);
    },
    [handleSelectVoice]
  );

  const handleTriggerAiSync = useCallback(() => {
    void handleTriggerAiSeparation();
  }, [handleTriggerAiSeparation]);

  const handleAiRealignSync = useCallback(
    (custom?: string, mode?: 'concert' | 'whisper') => {
      void handleAiRealignLyrics(custom, mode);
    },
    [handleAiRealignLyrics]
  );

  const handleUnlockAudio = useCallback(() => {
    const eng = engineRef.current;
    if (!eng) return;
    void (async () => {
      await eng.unlockAudio();
      const ytPos = stageRef.current?.ytGetCurrentTime() ?? 0;
      const resumeSec = ytPos > 0.2 ? ytPos : clockStore.getSnapshot().currentTimeSec;
      await eng.seek(resumeSec);
      await eng.play();
      setAudioUnlockNeeded(false);
      syncEngineSnapshot();
    })();
  }, [clockStore, syncEngineSnapshot]);

  const handleOpenSettingsModal = useCallback(() => setSettingsOpen(true), []);
  const handleCloseSettingsModal = useCallback(() => setSettingsOpen(false), []);
  const handleOpenVoiceModal = useCallback(() => setVoiceOpen(true), []);
  const handleCloseQrModal = useCallback(() => setQrOpen(false), []);
  const handleToggleFullscreen = useCallback(() => stageRef.current?.toggleFullscreen(), []);
  const handleExitAndOpenAddSong = useCallback(
    () => exitFullscreenThen(focusSearchFromQueue),
    [exitFullscreenThen, focusSearchFromQueue]
  );
  const handleExitAndOpenVoiceStudio = useCallback(
    () => exitFullscreenThen(() => setVoiceOpen(true)),
    [exitFullscreenThen]
  );
  const handleExitAndOpenQr = useCallback(
    () => exitFullscreenThen(() => setQrOpen(true)),
    [exitFullscreenThen]
  );
  const handleToggleGuestReorder = useCallback(
    (allowed: boolean) => {
      void handleUpdateSettings({ allowGuestReorder: allowed });
    },
    [handleUpdateSettings]
  );
  const handleUpdateSettingsSync = useCallback(
    (patch: Partial<RoomSettings>) => {
      void handleUpdateSettings(patch);
    },
    [handleUpdateSettings]
  );
  const handleLyricsFontScaleChange = useCallback(
    (scale: number) => {
      void handleUpdateSettings({ lyricsFontScale: clampLyricsFontScale(scale) });
    },
    [handleUpdateSettings]
  );
  const handleClearCacheSync = useCallback(() => {
    void karaokeCache.clearAll().then(async () => {
      await refreshCacheStats();
      showToast('ล้างแคช IndexedDB เรียบร้อย');
    });
  }, [refreshCacheStats, showToast]);
  const handleRefreshWorkerStatusSync = useCallback(() => {
    void refreshWorkerStatus();
  }, [refreshWorkerStatus]);

  const upcomingQueue6 = useMemo(() => queued.slice(0, 6), [queued]);

  const fullscreenSearchProps = useMemo(
    () => ({
      defaultAudioFormat: settings.audioFormat,
      defaultReplaceExisting: settings.replaceExistingFormat,
      requestedBy,
      onSubmitSong: handleAddSongSubmit,
    }),
    [settings.audioFormat, settings.replaceExistingFormat, requestedBy, handleAddSongSubmit]
  );

  const currentLyricsText = useMemo(
    () => stageLyrics.map((l) => l.text).join('\n'),
    [stageLyrics]
  );

  const mixerProps = useMemo(
    () => ({
      levels,
      muted,
      solo,
      pitchSemitones,
      lockDrumsPitch,
      hasBackingVocalLoaded,
      hasAiVocalLoaded,
      songStatus: playingSongRecord ? playingSongRecord.status : null,
      isDispatchingAi,
      voiceCovers: sortedVoiceCovers,
      activeVoiceId,
      loadingVoiceId,
      isSwappingVoice,
      onLevelChange: handleLevelChange,
      onToggleMute: handleToggleMute,
      onToggleSolo: handleToggleSolo,
      onPitchChange: handlePitchChange,
      onTempoChange: handleTempoChange,
      onToggleLockDrumsPitch: handleToggleLockDrumsPitch,
      onResetAll: handleResetAllMixer,
      onSelectVoice: handleSelectVoiceSync,
      onApplyVocalBlend: handleApplyVocalBlend,
      onTriggerAiSeparation: handleTriggerAiSync,
    }),
    [
      levels,
      muted,
      solo,
      pitchSemitones,
      lockDrumsPitch,
      hasBackingVocalLoaded,
      hasAiVocalLoaded,
      playingSongRecord,
      isDispatchingAi,
      sortedVoiceCovers,
      activeVoiceId,
      loadingVoiceId,
      isSwappingVoice,
      handleLevelChange,
      handleToggleMute,
      handleToggleSolo,
      handlePitchChange,
      handleTempoChange,
      handleToggleLockDrumsPitch,
      handleResetAllMixer,
      handleSelectVoiceSync,
      handleApplyVocalBlend,
      handleTriggerAiSync,
    ]
  );

  return (
    <div className="mx-auto flex min-h-screen max-w-[1580px] flex-col gap-4 px-3 pb-24 pt-3 sm:px-5 sm:pt-4">
      {/* Slim YouTube Music–Style Top Navigation Bar */}
      <header className="relative z-40 flex flex-wrap items-center justify-between gap-3 border-b border-white/8 pb-3">
        <div className="flex items-center gap-2.5">
          {searchViewOpen ? (
            <button
              type="button"
              onClick={() => setSearchViewOpen(false)}
              className="rounded-full p-2 text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="กลับหน้าเวที"
              title="กลับหน้าเวที"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          ) : (
            <Link
              href="/"
              className="rounded-full p-2 text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="กลับหน้าหลัก"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
          )}
          <button
            type="button"
            onClick={() => setSearchViewOpen(false)}
            className="flex items-center gap-2 text-left"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#ff5a1f] text-white">
              <Radio className="h-4 w-4" />
            </span>
            <h1 className="font-display text-base font-bold text-white">
              {room?.name || `BandBox ${roomCode}`}
            </h1>
            <span className="rounded-md bg-white/8 px-2 py-0.5 font-mono-tech text-xs font-semibold text-slate-300">
              {roomCode}
            </span>
          </button>
        </div>

        {/* Center YouTube Music–Style Live Autocomplete & Instant Search Bar (local typing isolated!) */}
        <YouTubeMusicSearchBar
          query={submittedSearchQuery}
          onOpenFullSearch={openInlineSearch}
          onQuickAddSong={handleAddSongInternal}
          defaultAudioFormat={settings.audioFormat}
          defaultReplaceExisting={settings.replaceExistingFormat}
          requestedBy={requestedBy}
          focusSignal={searchFocusSignal}
        />

        {/* Right Compact Action Buttons */}
        <div className="order-2 flex flex-wrap items-center gap-1.5 md:order-3">
          {workerStatus && (() => {
            const onlineCount = workerStatus.homePc.onlineCount ?? (workerStatus.homePc.online ? 1 : 0);
            const idleCount = workerStatus.homePc.idleCount ?? (workerStatus.homePc.online && !(workerStatus.homePc.busyLane1 || workerStatus.homePc.busyLane2) ? 1 : 0);
            const allBusy = workerStatus.homePc.online && idleCount === 0;
            const clusterTooltip =
              workerStatus.homePc.online && workerStatus.homePc.workers && workerStatus.homePc.workers.length > 0
                ? workerStatus.homePc.workers
                    .map(
                      (n) =>
                        `[${n.role === 'primary' ? 'เครื่องหลัก' : 'เครื่องช่วย'}] ${n.workerId} (${n.gpu || 'GPU'}) • ${
                          n.busyLane1 || n.busyLane2 ? n.currentTaskLabel || 'กำลังทำงาน' : 'พร้อมรับงาน'
                        }`
                    )
                    .join('\n')
                : workerStatus.homePc.online
                  ? `${workerStatus.homePc.gpu || 'GPU Worker'} • ${
                      workerStatus.homePc.currentTaskLabel || 'พร้อมรับงาน'
                    }${workerStatus.homePc.tunnelConnected ? ' (Cloudflare Tunnel ✓)' : ''}`
                  : 'AI แยกเสียงบนคอมที่บ้านกำลัง OFFLINE • เปิดแอป BandBox AI Studio บนคอมเพื่อเริ่มทำงาน (เพลงที่แยกไว้แล้วยังร้องจาก Drive ได้ปกติ)';

            return (
              <button
                type="button"
                onClick={() => void refreshWorkerStatus()}
                title={clusterTooltip}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                  workerStatus.homePc.online
                    ? allBusy
                      ? 'border-amber-400/35 bg-amber-500/12 text-amber-200 hover:bg-amber-500/20'
                      : 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200 hover:bg-emerald-500/20'
                    : 'border-rose-400/35 bg-rose-500/12 text-rose-200 hover:bg-rose-500/20'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    workerStatus.homePc.online
                      ? allBusy
                        ? 'animate-pulse bg-amber-400'
                        : 'bg-emerald-400'
                      : 'bg-rose-400'
                  }`}
                />
                {workerStatus.homePc.online
                  ? onlineCount > 1
                    ? allBusy
                      ? `AI: ${onlineCount} เครื่อง (กำลังทำ)`
                      : `AI: ${onlineCount} เครื่อง`
                    : allBusy
                      ? 'AI: กำลังทำงาน'
                      : 'AI: ONLINE'
                  : 'AI: OFFLINE'}
              </button>
            );
          })()}
          <button
            type="button"
            onClick={() => setVoiceOpen(true)}
            title={
              workerStatus?.homePc.currentTaskLabel &&
              /โคลน|แปลงเสียง|เทรน|RVC/i.test(workerStatus.homePc.currentTaskLabel)
                ? `กำลังทำงานพื้นหลัง: ${workerStatus.homePc.currentTaskLabel}`
                : 'โคลนเสียงร้องของคุณ (RVC v2)'
            }
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
              workerStatus?.homePc.currentTaskLabel &&
              /โคลน|แปลงเสียง|เทรน|RVC/i.test(workerStatus.homePc.currentTaskLabel)
                ? 'border-fuchsia-400/50 bg-fuchsia-500/20 text-fuchsia-100 hover:bg-fuchsia-500/30'
                : 'border-white/12 bg-white/6 text-fuchsia-200 hover:bg-fuchsia-500/20'
            }`}
          >
            {workerStatus?.homePc.currentTaskLabel &&
            /โคลน|แปลงเสียง|เทรน|RVC/i.test(workerStatus.homePc.currentTaskLabel) ? (
              <span className="h-2 w-2 animate-pulse rounded-full bg-fuchsia-400" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {workerStatus?.homePc.currentTaskLabel &&
            /โคลน|แปลงเสียง|เทรน|RVC/i.test(workerStatus.homePc.currentTaskLabel)
              ? 'กำลังโคลนเสียง...'
              : 'โคลนเสียง'}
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

      {/* Inline YouTube Music Search & Ready Library View (Music keeps playing in Floating Mini-MV!) */}
      {searchViewOpen ? (
        <InlineSearchResultsView
          query={submittedSearchQuery}
          defaultAudioFormat={settings.audioFormat}
          defaultReplaceExisting={settings.replaceExistingFormat}
          requestedBy={requestedBy}
          onRequestedByChange={handleRequestedByChange}
          onClose={closeInlineSearch}
          onSubmitSong={handleAddSongSubmit}
        />
      ) : null}

      {/* Main Responsive Stage + Mixer + YouTube Music Tabbed Queue Layout (NEVER unmounts StagePlayer!) */}
      <div
        className={
          searchViewOpen
            ? 'pointer-events-none'
            : 'grid flex-1 grid-cols-1 gap-5 lg:grid-cols-12'
        }
      >
        {/* Left: Pure 16:9 Stage (becomes Floating Mini-Player PiP during Search!) + Mixer */}
        <div className={searchViewOpen ? '' : 'flex flex-col gap-4 lg:col-span-8'}>
          <div
            className={
              searchViewOpen
                ? canControlPlayback
                  ? 'pointer-events-auto fixed bottom-[82px] right-4 z-40 w-[260px] shadow-[0_18px_48px_rgba(0,0,0,0.8)] sm:w-[320px]'
                  : 'hidden'
                : ''
            }
          >
            <StagePlayer
              ref={stageRef}
              title={stageTitle}
              artist={stageArtist}
              thumbnailUrl={playingSongRecord?.thumbnailUrl ?? null}
              youtubeId={stageYoutubeId}
              mode={stageMode}
              isPlaying={isPlaying}
              hasAudioLoaded={engineLoaded}
              clockStore={clockStore}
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
              currentLyricsText={currentLyricsText}
              lyricsFont={settings.lyricsFont}
              lyricsCustomFont={settings.lyricsCustomFont}
              lyricsFontScale={settings.lyricsFontScale}
              onLyricsFontScaleChange={handleLyricsFontScaleChange}
              mvIntroEndSec={mvIntroEndSec}
              statusBanner={statusBanner}
              miniMode={searchViewOpen}
              onRestoreFromMini={closeInlineSearch}
              autoPlayRequestId={autoPlayRequestId}
              onPlayPause={handlePlayPause}
              onSeek={handleSeek}
              onSkipNext={handleSkipNextSync}
              onMasterVolumeChange={handleMasterVolumeChange}
              onToggleLyricsOverlay={handleToggleLyricsOverlay}
              onSkipMvIntro={handleSkipMvIntro}
              onFullscreenChange={setIsFullscreen}
              onExternalDuration={handleExternalDuration}
              onExternalPlayStateChange={handleExternalPlayStateChange}
              onYoutubeEnded={handleSkipNextSync}
              onAdjustSyncOffset={handleAdjustSyncOffset}
              onResetSyncOffset={handleResetSyncOffset}
              onSyncFirstLineHere={handleSyncFirstLineHere}
              onAiRealignLyrics={handleAiRealignSync}
              upcomingQueue={upcomingQueue6}
              cachedKeys={cachedKeys}
              onPlayQueueItem={handlePlayQueueItem}
              onExitAndOpenAddSong={handleExitAndOpenAddSong}
              onExitAndOpenVoiceStudio={handleExitAndOpenVoiceStudio}
              onExitAndOpenQr={handleExitAndOpenQr}
              fullscreenSearchProps={fullscreenSearchProps}
              mixerProps={mixerProps}
            />
          </div>

          <div className={searchViewOpen ? 'hidden' : ''}>
            <BandBoxMixer
              levels={levels}
              muted={muted}
              solo={solo}
              clockStore={clockStore}
              visible={!searchViewOpen && !isFullscreen}
              masterVolume={masterVolume}
              pitchSemitones={pitchSemitones}
              tempoRate={tempoRate}
              lockDrumsPitch={lockDrumsPitch}
              audioFormat={settings.audioFormat}
              engineBackend={engineBackend}
              engineLoaded={engineLoaded}
              hasBackingVocalLoaded={hasBackingVocalLoaded}
              hasAiVocalLoaded={hasAiVocalLoaded}
              audioUnlockNeeded={audioUnlockNeeded}
              songStatus={playingSongRecord ? playingSongRecord.status : null}
              songErrorMessage={playingSongRecord ? playingSongRecord.errorMessage : null}
              driveUploadWarning={
                playingSongRecord ? playingSongRecord.driveFiles?.driveUploadError ?? null : null
              }
              isLoadingStems={isLoadingStems}
              isDispatchingAi={isDispatchingAi}
              hasActiveSong={Boolean(playing)}
              workerOnline={workerStatus ? workerStatus.homePc.online : null}
              workerCurrentTask={workerStatus?.homePc.currentTaskLabel ?? null}
              disabled={stageMode === 'karaoke_direct'}
              onLevelChange={handleLevelChange}
              onToggleMute={handleToggleMute}
              onToggleSolo={handleToggleSolo}
              onMasterVolumeChange={handleMasterVolumeChange}
              onPitchChange={handlePitchChange}
              onTempoChange={handleTempoChange}
              onToggleLockDrumsPitch={handleToggleLockDrumsPitch}
              onResetAll={handleResetAllMixer}
              onOpenSettings={handleOpenSettingsModal}
              onTriggerAiSeparation={handleTriggerAiSync}
              onUnlockAudio={handleUnlockAudio}
              voiceCovers={sortedVoiceCovers}
              activeVoiceId={activeVoiceId}
              loadingVoiceId={loadingVoiceId}
              convertingVoiceLabel={
                pendingVoiceCover && playingSongId && pendingVoiceCover.songId === playingSongId
                  ? `${pendingVoiceCover.voiceName} v${pendingVoiceCover.version}`
                  : null
              }
              isSwappingVoice={isSwappingVoice}
              onSelectVoice={handleSelectVoiceSync}
              onApplyVocalBlend={handleApplyVocalBlend}
              onOpenVoiceStudio={handleOpenVoiceModal}
              onExportFullCover={handleExportFullCover}
              localhostUpgradeUrl={localhostUpgradeUrl}
            />
          </div>
        </div>

        {/* Right: YouTube Music Tabbed Queue / Lyrics / Wishlist Panel (unmounted during inline search!) */}
        {!searchViewOpen && (
          <div className="lg:col-span-4">
            <QueuePanel
              playing={playing}
              queued={queued}
              wishlistCount={wishlistCount}
              wishlist={wishlist}
              cachedKeys={cachedKeys}
              prefetchingKey={prefetchingKey}
              preloadedReadyKey={preloadedReadyKey}
              roomAudioFormat={settings.audioFormat}
              lyrics={stageLyrics}
              clockStore={clockStore}
              syncOffsetMs={syncOffsetMs}
              isPlaying={isPlaying}
              onAddSongClick={focusSearchFromQueue}
              onPlayItem={handlePlayQueueItem}
              onPlayNext={handlePlayNextQueueItem}
              onMove={handleMoveQueueItem}
              onRemove={handleRemoveQueueItem}
              onReprocessFormat={handleReprocessQueueItem}
              onSeekToTime={handleSeek}
            />
          </div>
        )}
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
          clockStore={clockStore}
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
          currentLyricsText={currentLyricsText}
          lyricsFontScale={settings.lyricsFontScale}
          onLyricsFontScaleChange={handleLyricsFontScaleChange}
          onPlayPause={handlePlayPause}
          onSeek={handleSeek}
          onSkipNext={handleSkipNextSync}
          onMasterVolumeChange={handleMasterVolumeChange}
          onToggleFullscreen={handleToggleFullscreen}
          onToggleLyricsOverlay={handleToggleLyricsOverlay}
          onAdjustSyncOffset={handleAdjustSyncOffset}
          onResetSyncOffset={handleResetSyncOffset}
          onSyncFirstLineHere={handleSyncFirstLineHere}
          onAiRealignLyrics={handleAiRealignSync}
          onTrackClick={searchViewOpen ? closeInlineSearch : undefined}
        />
      )}

      {/* Native <dialog> Modals */}
      <QrShareDialog
        open={qrOpen}
        roomCode={roomCode}
        allowGuestReorder={settings.allowGuestReorder}
        onToggleGuestReorder={handleToggleGuestReorder}
        onClose={handleCloseQrModal}
      />

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        workerStatus={workerStatus}
        tabletCapability={tabletCapability}
        cacheStats={cacheStats}
        onUpdateSettings={handleUpdateSettingsSync}
        onClearCache={handleClearCacheSync}
        onRefreshWorkerStatus={handleRefreshWorkerStatusSync}
        onClose={handleCloseSettingsModal}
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
        onConversionStarted={setPendingVoiceCover}
        onConversionFailed={() => setPendingVoiceCover(null)}
        onRefreshRoom={() => void fetchHostQueue(true)}
        onToast={showToast}
        localhostUpgradeUrl={localhostUpgradeUrl}
        onClose={() => setVoiceOpen(false)}
      />
    </div>
  );
}
