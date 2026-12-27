'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Cpu,
  Download,
  ExternalLink,
  FileAudio,
  Loader2,
  Mic,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Upload,
  Wand2,
  X,
} from 'lucide-react';
import {
  getVoiceCoverKey,
  type SongRecord,
  type VoiceCoverFile,
  type VoiceModelRecord,
  type VoiceWorkerStatus,
} from '@/lib/types';

interface VoiceCloneDialogProps {
  open: boolean;
  roomCode: string;
  hostToken: string;
  playingSong: SongRecord | null;
  activeVoiceId: string | null;
  onSelectVoice: (voiceId: string | null) => void;
  onExportFullCover: (voiceId: string, outFormat: 'mp3' | 'flac') => void;
  onDeleteVoiceCover?: (coverKey: string) => Promise<void> | void;
  onConversionStarted?: (info: {
    songId: string;
    coverId: string;
    voiceName: string;
    version: number;
  }) => void;
  onConversionFailed?: () => void;
  onRefreshRoom: () => void;
  onToast: (msg: string) => void;
  localhostUpgradeUrl?: string | null;
  onClose: () => void;
}

type TabId = 'library' | 'import' | 'train';

export function VoiceCloneDialog({
  open,
  roomCode,
  hostToken,
  playingSong,
  activeVoiceId,
  onSelectVoice,
  onExportFullCover,
  onDeleteVoiceCover,
  onConversionStarted,
  onConversionFailed,
  onRefreshRoom,
  onToast,
  localhostUpgradeUrl,
  onClose,
}: VoiceCloneDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const meterAudioCtxRef = useRef<AudioContext | null>(null);
  const meterRafRef = useRef<number>(0);
  const heardVoiceDuringRecRef = useRef<boolean>(false);
  const prevConvertingRef = useRef<string | null>(null);
  const onRefreshRoomRef = useRef(onRefreshRoom);
  const onToastRef = useRef(onToast);
  const onCloseRef = useRef(onClose);
  const onConversionFailedRef = useRef(onConversionFailed);
  onRefreshRoomRef.current = onRefreshRoom;
  onToastRef.current = onToast;
  onCloseRef.current = onClose;
  onConversionFailedRef.current = onConversionFailed;

  const [tab, setTab] = useState<TabId>('library');
  const [statusData, setStatusData] = useState<VoiceWorkerStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Conversion form state
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const [pitchShift, setPitchShift] = useState<number>(0);
  const [indexRate, setIndexRate] = useState<number>(0.55);
  const [addStudioReverb, setAddStudioReverb] = useState<boolean>(true);
  const [separateBackingVocals, setSeparateBackingVocals] = useState<boolean>(true);
  const [matchLoudness, setMatchLoudness] = useState<boolean>(true);
  const [submittingConvert, setSubmittingConvert] = useState(false);
  const [confirmDeleteCoverKey, setConfirmDeleteCoverKey] = useState<string | null>(null);
  const [deletingCoverKey, setDeletingCoverKey] = useState<string | null>(null);

  // Import form state
  const [importName, setImportName] = useState('');
  const [pthFile, setPthFile] = useState<File | null>(null);
  const [indexFile, setIndexFile] = useState<File | null>(null);
  const [submittingImport, setSubmittingImport] = useState(false);

  // Train form state
  const [trainName, setTrainName] = useState('เสียงของฉัน');
  const [trainEpochs, setTrainEpochs] = useState<number>(150);
  const [autoCleanup, setAutoCleanup] = useState<boolean>(true);
  const [trainClips, setTrainClips] = useState<Array<{ id: string; file: File; url: string }>>([]);
  const [submittingTrain, setSubmittingTrain] = useState(false);
  const [resumingVoiceId, setResumingVoiceId] = useState<string | null>(null);
  const [syncingDriveVoiceId, setSyncingDriveVoiceId] = useState<string | null>(null);
  const [pullingFromDrive, setPullingFromDrive] = useState<boolean>(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [micLevel, setMicLevel] = useState<number>(0);
  const [micSilentWarning, setMicSilentWarning] = useState<boolean>(false);

  const fetchVoices = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const res = await fetch('/api/voices', { cache: 'no-store' });
      const data = (await res.json()) as VoiceWorkerStatus & { error?: string };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || 'ไม่สามารถเชื่อมต่อ RVC v2 Worker บนคอมที่บ้านได้');
        return;
      }
      setErrorMsg(null);
      setStatusData(data);

      // Detect conversion completion and refresh room so the new voiceCover appears immediately
      const curConv = data.active?.converting_song_id ?? null;
      if (prevConvertingRef.current && !curConv) {
        onRefreshRoomRef.current();
        if (data.active?.last_error) {
          onConversionFailedRef.current?.();
          onToastRef.current(`แปลงเสียงไม่สำเร็จ: ${data.active.last_error}`);
          setErrorMsg(`แปลงเสียงไม่สำเร็จ: ${data.active.last_error}`);
        } else {
          onToastRef.current('แปลงเสียงร้องทั้งเพลงเสร็จแล้ว! กำลังโหลดเข้าแทร็ก AI ให้อัตโนมัติ...');
        }
      }
      prevConvertingRef.current = curConv;

      const readyVoices = (data.voices || []).filter((v) => v.status === 'ready');
      setSelectedVoiceId((cur) =>
        cur && readyVoices.some((v) => v.id === cur) ? cur : readyVoices[0]?.id || ''
      );
    } catch {
      setErrorMsg('เชื่อมต่อ GPU Worker ไม่สำเร็จ');
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      onRefreshRoomRef.current();
      void fetchVoices();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, fetchVoices]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = '';
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  }, []);

  // Poll every 3s while dialog is open and training/converting is active
  const hasActiveJob = Boolean(
    statusData?.active?.training_voice_id ||
      statusData?.active?.converting_song_id ||
      statusData?.voices?.some((v) => v.status === 'training')
  );

  useEffect(() => {
    if (!open || !hasActiveJob) return;
    const timer = setInterval(() => {
      void fetchVoices();
    }, 3000);
    return () => clearInterval(timer);
  }, [open, hasActiveJob, fetchVoices]);

  const refreshAudioDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === 'audioinput');
      setAudioDevices(mics);
      setSelectedDeviceId((cur) => {
        if (cur && mics.some((m) => m.deviceId === cur)) return cur;
        return mics[0]?.deviceId || '';
      });
    } catch {
      // ignore if insecure context
    }
  }, []);

  useEffect(() => {
    if (open && tab === 'train') {
      void refreshAudioDevices();
    }
  }, [open, tab, refreshAudioDevices]);

  const stopMeter = useCallback(() => {
    if (meterRafRef.current) {
      cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = 0;
    }
    if (meterAudioCtxRef.current) {
      void meterAudioCtxRef.current.close().catch(() => {});
      meterAudioCtxRef.current = null;
    }
    setMicLevel(0);
    setMicSilentWarning(false);
  }, []);

  const addTrainFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const items = files.map((file) => ({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      file,
      url: URL.createObjectURL(file),
    }));
    setTrainClips((prev) => [...prev, ...items]);
  }, []);

  const removeTrainClip = useCallback((id: string) => {
    setTrainClips((prev) => {
      const target = prev.find((c) => c.id === id);
      if (target) URL.revokeObjectURL(target.url);
      return prev.filter((c) => c.id !== id);
    });
  }, []);

  const clearTrainClips = useCallback(() => {
    setTrainClips((prev) => {
      for (const c of prev) URL.revokeObjectURL(c.url);
      return [];
    });
  }, []);

  // Cleanup microphone recorder & object URLs on unmount
  useEffect(() => {
    return () => {
      if (recordTimerRef.current) clearInterval(recordTimerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      stopMeter();
    };
  }, [stopMeter]);

  const postVoiceFormData = async (
    mode: 'import' | 'train',
    fd: FormData
  ): Promise<{ ok?: boolean; detail?: string; error?: string }> => {
    // Request short-lived HMAC ticket to upload large clips/.pth directly to Cloudflare Tunnel
    // (bypasses Vercel's 4.5 MB Serverless Function payload limit!)
    try {
      const ticketRes = await fetch('/api/voices/upload-ticket', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(hostToken ? { 'x-host-token': hostToken } : {}),
        },
        body: JSON.stringify({ roomCode, hostToken }),
      });
      const ticketData = (await ticketRes.json().catch(() => ({}))) as {
        ok?: boolean;
        directUpload?: boolean;
        uploadBaseUrl?: string;
        ticket?: string | null;
        error?: string;
      };
      if (!ticketRes.ok && ticketData.error) {
        throw new Error(ticketData.error);
      }
      if (ticketData.directUpload && ticketData.uploadBaseUrl) {
        const directRes = await fetch(
          `${ticketData.uploadBaseUrl.replace(/\/$/, '')}/voices/${mode}`,
          {
            method: 'POST',
            headers: ticketData.ticket ? { 'X-Upload-Ticket': ticketData.ticket } : undefined,
            body: fd,
          }
        );
        const directJson = (await directRes.json().catch(() => ({}))) as {
          ok?: boolean;
          detail?: string;
          error?: string;
        };
        if (!directRes.ok || !directJson.ok) {
          throw new Error(directJson.detail || directJson.error || 'ส่งไฟล์ไปยัง GPU Worker ไม่สำเร็จ');
        }
        return directJson;
      }
    } catch (directErr) {
      // If worker explicitly reported offline/auth error, surface it immediately
      if (directErr instanceof Error && /OFFLINE|authorization/i.test(directErr.message)) {
        throw directErr;
      }
    }

    const res = await fetch(
      `/api/voices?mode=${mode}&roomCode=${encodeURIComponent(roomCode)}`,
      {
        method: 'POST',
        headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        body: fd,
      }
    );
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      detail?: string;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(data.detail || data.error || 'ส่งข้อมูลไม่สำเร็จ');
    }
    return data;
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pthFile) {
      setErrorMsg('กรุณาเลือกไฟล์โมเดล .pth ก่อนครับ');
      return;
    }
    setSubmittingImport(true);
    setErrorMsg(null);
    try {
      const fd = new FormData();
      fd.append('name', importName.trim() || pthFile.name.replace(/\.pth$/i, ''));
      fd.append('pth_file', pthFile);
      if (indexFile) fd.append('index_file', indexFile);

      await postVoiceFormData('import', fd);
      setImportName('');
      setPthFile(null);
      setIndexFile(null);
      onToast('นำเข้าโมเดลเสียง RVC v2 เรียบร้อย พร้อมใช้แปลงเพลงทันที!');
      setTab('library');
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'นำเข้าโมเดลไม่สำเร็จ');
    } finally {
      setSubmittingImport(false);
    }
  };

  const handleStartStopRecording = async () => {
    if (isRecording) {
      mediaRecorderRef.current?.stop();
      if (recordTimerRef.current) {
        clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      stopMeter();
      setIsRecording(false);
      return;
    }

    setErrorMsg(null);
    try {
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
      };
      if (selectedDeviceId) {
        audioConstraints.deviceId = { exact: selectedDeviceId };
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      // Refresh device list now that permission is granted so real microphone names appear
      void refreshAudioDevices();

      // Attach live VU meter to verify real voice signal is entering the chosen microphone
      heardVoiceDuringRecRef.current = false;
      setMicSilentWarning(false);
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AudioCtx();
        meterAudioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const scratch = new Float32Array(analyser.fftSize);
        const startedAt = Date.now();

        const tickMeter = () => {
          analyser.getFloatTimeDomainData(scratch);
          let sum = 0;
          for (let i = 0; i < scratch.length; i++) sum += scratch[i] * scratch[i];
          const rms = Math.sqrt(sum / scratch.length);
          const pct = Math.min(100, Math.round(rms * 420));
          setMicLevel(pct);
          if (pct >= 4) {
            heardVoiceDuringRecRef.current = true;
            setMicSilentWarning(false);
          } else if (!heardVoiceDuringRecRef.current && Date.now() - startedAt > 3000) {
            setMicSilentWarning(true);
          }
          meterRafRef.current = requestAnimationFrame(tickMeter);
        };
        meterRafRef.current = requestAnimationFrame(tickMeter);
      } catch {
        // ignore if AudioContext blocked
      }

      recordChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size > 1000) {
          const ext = blob.type.includes('ogg') ? 'ogg' : 'webm';
          const file = new File([blob], `mic_recording_${Date.now()}.${ext}`, { type: blob.type });
          addTrainFiles([file]);
          if (!heardVoiceDuringRecRef.current) {
            setErrorMsg(
              'คลิปที่เพิ่งอัดแทบไม่มีเสียงเข้าไมค์เลยครับ — ลองกดปุ่มเล่นฟังตัวอย่างด้านล่าง หรือเปลี่ยนตัวเลือกไมโครโฟนด้านบนแล้วอัดใหม่ครับ'
            );
          } else {
            onToast('บันทึกคลิปเสียงจากไมค์แล้ว! กดปุ่มเล่นเพื่อฟังเช็กความชัดได้เลย');
          }
        }
        setRecordSeconds(0);
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordSeconds(0);
      setIsRecording(true);
      recordTimerRef.current = setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      stopMeter();
      setErrorMsg(
        'ไม่สามารถเข้าถึงไมโครโฟนได้ (ลองเปลี่ยนตัวเลือกไมค์ด้านบน หรือเปิดผ่าน localhost/HTTPS หรืออัปโหลดไฟล์เสียงแทนครับ)'
      );
    }
  };

  const handleTrainSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (trainClips.length === 0) {
      setErrorMsg('กรุณาอัปโหลดไฟล์เสียงหรืออัดเสียงจากไมค์อย่างน้อย 1 ไฟล์ (แนะนำรวม 5–15 นาที)');
      return;
    }
    setSubmittingTrain(true);
    setErrorMsg(null);
    try {
      const fd = new FormData();
      fd.append('name', trainName.trim() || 'เสียงของฉัน');
      fd.append('epochs', String(trainEpochs));
      fd.append('sample_rate', '40000');
      fd.append('auto_cleanup', autoCleanup ? 'true' : 'false');
      for (const item of trainClips) {
        fd.append('files', item.file);
      }

      await postVoiceFormData('train', fd);
      clearTrainClips();
      onToast('ส่งไฟล์เข้าคิวเทรน RVC v2 บนการ์ดจอ GTX 1060 แล้ว! ดูความคืบหน้าสดได้ด้านล่าง');
      setTab('library');
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'เริ่มเทรนไม่สำเร็จ');
    } finally {
      setSubmittingTrain(false);
    }
  };

  const handleResumeVoice = async (voice: VoiceModelRecord) => {
    setResumingVoiceId(voice.id);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/voices?mode=resume&voiceId=${encodeURIComponent(voice.id)}&roomCode=${encodeURIComponent(roomCode)}`,
        {
          method: 'POST',
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.detail || data.error || 'สั่งเทรนต่อไม่สำเร็จ');
      }
      onToast('กำลังเทรนเสียงต่อจากไฟล์เดิมบน GTX 1060 แล้วครับ! ไม่ต้องอัดเสียงใหม่');
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'สั่งเทรนต่อไม่สำเร็จ');
    } finally {
      setResumingVoiceId(null);
    }
  };

  const handleSyncVoiceDrive = async (voice: VoiceModelRecord) => {
    setSyncingDriveVoiceId(voice.id);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/voices?mode=sync-drive&voiceId=${encodeURIComponent(voice.id)}&roomCode=${encodeURIComponent(roomCode)}`,
        {
          method: 'POST',
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.detail || data.error || 'ซิงก์โมเดลขึ้น Google Drive ไม่สำเร็จ');
      }
      onToast(`สำรองโมเดล "${voice.name}" ขึ้น Google Drive 5TB เรียบร้อย!`);
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ซิงก์โมเดลขึ้น Google Drive ไม่สำเร็จ');
    } finally {
      setSyncingDriveVoiceId(null);
    }
  };

  const handleDeleteVoice = async (voice: VoiceModelRecord) => {
    try {
      const res = await fetch(
        `/api/voices?voiceId=${encodeURIComponent(voice.id)}&roomCode=${encodeURIComponent(roomCode)}`,
        {
          method: 'DELETE',
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
        throw new Error(d.detail || d.error || 'ลบโมเดลไม่สำเร็จ');
      }
      if (activeVoiceId === voice.id) onSelectVoice(null);
      onToast(`ลบโมเดล "${voice.name}" เรียบร้อย`);
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ลบโมเดลไม่สำเร็จ');
    }
  };

  const handleConvertCurrentSong = async () => {
    if (!playingSong || !selectedVoiceId) return;
    setSubmittingConvert(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/voices/convert', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(hostToken ? { 'x-host-token': hostToken } : {}),
        },
        body: JSON.stringify({
          roomCode,
          hostToken,
          song_id: playingSong.id,
          canonical_key: playingSong.canonicalKey,
          title: playingSong.title,
          artist: playingSong.artist,
          audio_format: playingSong.audioFormat || 'flac',
          voice_id: selectedVoiceId,
          pitch_shift: pitchShift,
          index_rate: indexRate,
          protect: 0.33,
          volume_envelope: 0.25,
          add_studio_reverb: addStudioReverb,
          separate_backing_vocals: separateBackingVocals,
          match_loudness: matchLoudness,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        cover_id?: string;
        voice_name?: string;
        version?: number;
        detail?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.detail || data.error || 'ส่งคำสั่งแปลงเสียงไม่สำเร็จ');
      }
      prevConvertingRef.current = playingSong.id;
      const vNum = data.version ?? nextVersionForSelectedVoice;
      const vLabel = data.version ? ` (เวอร์ชัน v${data.version})` : '';
      if (data.cover_id) {
        onConversionStarted?.({
          songId: playingSong.id,
          coverId: data.cover_id,
          voiceName:
            data.voice_name ||
            readyVoices.find((v) => v.id === selectedVoiceId)?.name ||
            selectedVoiceId,
          version: vNum,
        });
      }
      // Optimistically mark this song converting immediately so spinner, badge & 3s poller activate with zero lag
      setStatusData((prev) =>
        prev
          ? {
              ...prev,
              active: {
                ...prev.active,
                converting_song_id: playingSong.id,
                converting_voice_id: selectedVoiceId,
                converting_stage: `กำลังส่งงาน${vLabel}เข้าการ์ดจอ GTX 1060...`,
                last_error: null,
              },
            }
          : prev
      );
      onToast(`กำลังแปลงเสียงร้องทั้งเพลง${vLabel} ด้วย GTX 1060 (~40–75 วินาที)...`);
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'แปลงเสียงไม่สำเร็จ');
    } finally {
      setSubmittingConvert(false);
    }
  };

  const handlePullFromDrive = useCallback(async () => {
    setPullingFromDrive(true);
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/voices?mode=pull-drive&roomCode=${encodeURIComponent(roomCode)}`,
        {
          method: 'POST',
          headers: hostToken ? { 'x-host-token': hostToken } : undefined,
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        downloaded?: string[];
        alreadyLocal?: string[];
        error?: string;
        detail?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.detail || data.error || 'ดึงโมเดลเสียงจาก Google Drive ไม่สำเร็จ');
      }
      const dlCount = Array.isArray(data.downloaded) ? data.downloaded.length : 0;
      onToastRef.current(
        dlCount > 0
          ? `ดึงโมเดลเสียงจาก Google Drive ลงเครื่องแล้ว ${dlCount} โมเดล!`
          : 'โมเดลเสียงในเครื่องซิงก์ครบตรงกับ Google Drive แล้ว'
      );
      await fetchVoices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ดึงโมเดลเสียงจาก Google Drive ไม่สำเร็จ');
    } finally {
      setPullingFromDrive(false);
    }
  }, [roomCode, hostToken, fetchVoices]);

  const handleDeleteCover = async (coverKey: string) => {
    if (!onDeleteVoiceCover) return;
    setDeletingCoverKey(coverKey);
    setErrorMsg(null);
    try {
      await onDeleteVoiceCover(coverKey);
      setConfirmDeleteCoverKey(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'ลบเวอร์ชันเสียงไม่สำเร็จ');
    } finally {
      setDeletingCoverKey(null);
    }
  };

  const voices = statusData?.voices || [];
  const readyVoices = voices.filter((v) => v.status === 'ready');
  const existingCovers: VoiceCoverFile[] = playingSong?.driveFiles?.voiceCovers
    ? Object.entries(playingSong.driveFiles.voiceCovers)
        .map(([k, v]) => ({ ...v, coverId: v.coverId || k, version: v.version ?? 1 }))
        .sort((a, b) => {
          const nameCmp = (a.voiceName || '').localeCompare(b.voiceName || '');
          if (nameCmp !== 0) return nameCmp;
          return (a.version ?? 1) - (b.version ?? 1);
        })
    : [];
  const nextVersionForSelectedVoice = selectedVoiceId
    ? existingCovers
        .filter((c) => c.voiceId === selectedVoiceId)
        .reduce((maxV, c) => Math.max(maxV, c.version ?? 1), 0) + 1
    : 1;
  const isConvertingThisSong = Boolean(
    playingSong && statusData?.active?.converting_song_id === playingSong.id
  );
  const isConvertingOtherSong = Boolean(
    statusData?.active?.converting_song_id &&
      (!playingSong || statusData.active.converting_song_id !== playingSong.id)
  );
  const isTrainingAnyVoice = Boolean(statusData?.active?.training_voice_id);
  const workerReachable = Boolean(statusData?.ok);
  const rvcOnline = Boolean(statusData?.rvc?.ready);
  const missingRvcPackages = statusData?.rvc?.missingPackages || [];
  const connectedNodeLabel = statusData?.workerMeta?.gpu
    ? `${statusData.workerMeta.gpu}${statusData.workerMeta.workerId ? ` (${statusData.workerMeta.workerId})` : ''}`
    : statusData?.workerMeta?.workerId || 'คอมที่เชื่อมต่ออยู่';
  const hasStemsReady = Boolean(
    playingSong &&
      (playingSong.status === 'ready' ||
        Boolean(playingSong.driveFiles?.vocals?.fileId) ||
        Boolean(playingSong.driveFiles?.localCached))
  );
  const canConvertPlayingSong = Boolean(
    playingSong &&
      hasStemsReady &&
      rvcOnline &&
      readyVoices.length > 0 &&
      Boolean(selectedVoiceId) &&
      !isConvertingThisSong &&
      !isConvertingOtherSong &&
      !isTrainingAnyVoice
  );
  const convertDisabledReason: string | null = isConvertingThisSong
    ? null
    : !playingSong
      ? 'ยังไม่ได้เปิดเพลง — เลือกเพลงจากคิวด้านขวาก่อนครับ'
      : !rvcOnline
        ? workerReachable
          ? `เครื่อง ${connectedNodeLabel} ออนไลน์และแยกแทร็กได้ แต่ยังไม่ได้ติดตั้ง RVC/Applio — กรุณาเปิดเครื่องที่มี RVC/Applio ออนไลน์ไว้ด้วยครับ`
          : 'AI Worker (RVC v2) บนคอมที่บ้านปิดอยู่ — เปิดแอป BandBox AI Studio บนคอมก่อนครับ'
        : isTrainingAnyVoice
          ? `กำลังเทรนโมเดลเสียงอยู่บน ${connectedNodeLabel} กรุณารอให้เทรนเสร็จก่อนครับ`
          : isConvertingOtherSong
            ? `กำลังแปลงเสียงเพลงอื่นอยู่บน ${connectedNodeLabel} กรุณารอให้เสร็จก่อนครับ`
            : !hasStemsReady
              ? `เพลงนี้ยังแยก 4 แทร็กไม่เสร็จ (สถานะ: ${playingSong.status}) — กดปุ่มแยก 4 แทร็กก่อนแล้วค่อยแปลงเสียงครับ`
              : null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="studio-dialog !w-[min(96vw,60rem)] max-h-[90vh] open:flex flex-col"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-fuchsia-500/20 text-fuchsia-300 ring-1 ring-fuchsia-400/40">
            <Sparkles className="h-5 w-5" />
          </span>
          <div>
            <h1 id={titleId} className="font-display text-lg font-bold text-white">
              โคลนเสียงฉันร้องทั้งเพลง (RVC v2 Studio)
            </h1>
            <p className="text-xs text-slate-400">
              นำเข้า `.pth/.index` หรือเทรนเสียงคุณ 5–15 นาทีบนการ์ดจอ GPU แล้วสลับเสียงร้องทั้งเพลงได้ทันที
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
          aria-label="ปิด"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Tabs */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-black/25 px-5 py-2.5">
        <div className="flex flex-wrap gap-1.5">
          {[
            { id: 'library' as const, label: `คลังเสียง & แปลงเพลงนี้ (${readyVoices.length})` },
            { id: 'import' as const, label: 'นำเข้า .pth / .index' },
            { id: 'train' as const, label: 'เทรนเสียงฉัน (5–15 นาที)' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setErrorMsg(null);
                setTab(t.id);
              }}
              className={`rounded-xl px-3.5 py-1.5 text-xs font-bold transition ${
                tab === t.id
                  ? 'bg-fuchsia-500/25 text-fuchsia-200 ring-1 ring-fuchsia-400/50'
                  : 'bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono-tech font-semibold ${
              statusData?.rvc.ready
                ? 'bg-emerald-500/20 text-emerald-300'
                : loadingStatus || workerReachable
                  ? 'bg-amber-500/20 text-amber-200'
                  : 'bg-rose-500/20 text-rose-200'
            }`}
          >
            <Cpu className="h-3 w-3" />
            {statusData?.rvc.ready
              ? `RVC v2 READY${statusData.workerMeta?.gpu ? ` • ${statusData.workerMeta.gpu.replace(/^NVIDIA\s+GeForce\s+/i, '')}` : ''}`
              : loadingStatus
                ? 'CHECKING...'
                : workerReachable
                  ? 'RVC ยังไม่ติดตั้งบนเครื่องนี้'
                  : 'AI WORKER: OFFLINE'}
          </span>
        </div>
      </div>

      {/* Body */}
      <div className="studio-scroll flex-1 space-y-4 overflow-y-auto p-5 text-sm">
        {errorMsg && (
          <div className="rounded-xl border border-rose-400/40 bg-rose-500/15 px-3.5 py-2.5 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}
        {workerReachable && !rvcOnline && (
          <div className="rounded-xl border border-amber-400/35 bg-amber-500/12 px-3.5 py-2.5 text-xs leading-relaxed text-amber-100">
            <strong className="font-bold text-amber-200">
              AI Worker ออนไลน์อยู่ ({connectedNodeLabel}) แต่เครื่องนี้ยังไม่ได้ติดตั้งระบบโคลนเสียง RVC/Applio
            </strong>
            <div className="mt-1 text-amber-200/90">
              {!statusData?.rvc.applioInstalled ? '• ยังไม่มีโฟลเดอร์ worker/applio บนเครื่องนี้ ' : ''}
              {missingRvcPackages.length > 0 ? `• ขาดแพ็กเกจ: ${missingRvcPackages.join(', ')}` : ''}
            </div>
            <div className="mt-1 text-amber-100/90">
              เครื่องนี้ช่วยแยก 4 แทร็กได้ตามปกติครับ — ส่วนการโคลนเสียง ระบบจะสลับไปใช้เครื่องที่มี RVC/Applio ให้อัตโนมัติเมื่อเครื่องนั้นออนไลน์อยู่
            </div>
          </div>
        )}

        {/* TAB 1: Library & Convert Playing Song */}
        {tab === 'library' && (
          <div className="space-y-5">
            {/* Active Song Conversion Box */}
            <section className="rounded-2xl border border-fuchsia-400/30 bg-fuchsia-500/10 p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-sm font-bold text-white">
                    แปลงเพลงที่กำลังเปิดอยู่เป็นเสียงคุณทั้งเพลง
                  </h2>
                  <p className="text-xs text-slate-300">
                    {playingSong
                      ? `${playingSong.title}${playingSong.artist ? ` • ${playingSong.artist}` : ''}`
                      : 'ยังไม่ได้เปิดเพลง — เลือกเพลงจากคิวและแยก 4 แทร็กก่อนครับ'}
                  </p>
                </div>
                {(isConvertingThisSong || isConvertingOtherSong) && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/20 px-3 py-1 text-xs font-bold text-amber-200">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      {statusData?.active?.converting_stage || 'กำลังแปลงเสียงทั้งเพลงด้วย GTX 1060...'}
                    </span>
                    <button
                      type="button"
                      onClick={onClose}
                      className="rounded-full border border-white/15 bg-white/10 px-3 py-1 text-xs font-semibold text-white transition hover:bg-white/20"
                    >
                      ซ่อนไปร้องเพลงต่อ →
                    </button>
                  </div>
                )}
              </div>

              {(isConvertingThisSong || isConvertingOtherSong) && (
                <p className="rounded-xl border border-fuchsia-400/25 bg-fuchsia-500/10 px-3 py-2 text-xs text-fuchsia-200">
                  ทำงานพื้นหลังบนการ์ดจอ GTX 1060 อัตโนมัติ — คุณสามารถกดปิดหน้าต่างนี้ไปร้องหรือเปลี่ยนเพลงอื่นต่อได้เลย พอเสร็จแล้วเวอร์ชันเสียงใหม่จะขึ้นในแถบ AI VOCALS ให้ทันทีครับ
                </p>
              )}

              {!errorMsg &&
                !isConvertingThisSong &&
                !isConvertingOtherSong &&
                statusData?.active?.last_error && (
                  <div className="mb-3 rounded-xl border border-rose-400/40 bg-rose-500/15 px-3 py-2 text-xs text-rose-200">
                    งานแปลงเสียงล่าสุดไม่สำเร็จ: {statusData.active.last_error}
                  </div>
                )}

              {readyVoices.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/15 bg-black/25 p-4 text-center text-xs text-slate-300">
                  ยังไม่มีโมเดลเสียงในคลัง — กดแท็บ{' '}
                  <button
                    type="button"
                    onClick={() => setTab('import')}
                    className="font-bold text-fuchsia-300 underline"
                  >
                    นำเข้า .pth / .index
                  </button>{' '}
                  หรือ{' '}
                  <button
                    type="button"
                    onClick={() => setTab('train')}
                    className="font-bold text-cyan-300 underline"
                  >
                    เทรนเสียงฉัน (5–15 นาที)
                  </button>{' '}
                  ได้เลยครับ
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-slate-200">
                        เลือกโมเดลเสียง
                      </label>
                      <select
                        value={selectedVoiceId}
                        onChange={(e) => setSelectedVoiceId(e.target.value)}
                        className="w-full rounded-xl border border-white/15 bg-[#0f131d] px-3 py-2 text-xs text-white"
                      >
                        {readyVoices.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name} {v.hasIndex ? '(มี .index)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <div className="mb-1 flex items-center justify-between text-xs font-semibold text-slate-200">
                        <span>ปรับคีย์เสียง (Pitch Shift)</span>
                        <span className="font-mono-tech text-fuchsia-300">
                          {pitchShift > 0 ? `+${pitchShift}` : pitchShift} st
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {[
                          { v: -12, label: '-12 (หญิง→ชาย)' },
                          { v: 0, label: '0 (โทนเดิม)' },
                          { v: 12, label: '+12 (ชาย→หญิง)' },
                        ].map((preset) => (
                          <button
                            key={preset.v}
                            type="button"
                            onClick={() => setPitchShift(preset.v)}
                            className={`flex-1 rounded-lg px-2 py-1.5 text-xs font-semibold transition ${
                              pitchShift === preset.v
                                ? 'bg-fuchsia-500 text-white'
                                : 'bg-white/8 text-slate-300 hover:bg-white/15'
                            }`}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <span className="font-mono-tech text-xs text-slate-400">-12</span>
                        <input
                          type="range"
                          min={-12}
                          max={12}
                          step={1}
                          value={pitchShift}
                          onChange={(e) => setPitchShift(Number(e.target.value))}
                          aria-label="Pitch Shift semitones"
                          className="w-full accent-fuchsia-400"
                        />
                        <span className="font-mono-tech text-xs text-slate-400">+12</span>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-3 rounded-xl bg-black/25 px-3 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="flex items-center gap-2 text-slate-300">
                          <span>Index Blend:</span>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={indexRate}
                            onChange={(e) => setIndexRate(Number(e.target.value))}
                            className="w-24 accent-fuchsia-400"
                          />
                          <span className="font-mono-tech text-fuchsia-200">
                            {indexRate.toFixed(2)}
                          </span>
                        </label>
                        <label className="flex cursor-pointer items-center gap-1.5 text-slate-300">
                          <input
                            type="checkbox"
                            checked={addStudioReverb}
                            onChange={(e) => setAddStudioReverb(e.target.checked)}
                            className="h-3.5 w-3.5 accent-fuchsia-500"
                          />
                          ใส่ Reverb เบาๆ ให้กลืนกับดนตรี
                        </label>
                      </div>

                      <button
                        type="button"
                        disabled={!canConvertPlayingSong || submittingConvert}
                        onClick={() => void handleConvertCurrentSong()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-fuchsia-500 to-[#ff5a1f] px-4 py-2 text-xs font-bold text-white shadow transition hover:brightness-110 disabled:opacity-40"
                      >
                        {submittingConvert || isConvertingThisSong ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Wand2 className="h-4 w-4" />
                        )}
                        {nextVersionForSelectedVoice > 1
                          ? `สร้างเวอร์ชันใหม่ (v${nextVersionForSelectedVoice})`
                          : 'สร้างเวอร์ชัน v1 ทั้งเพลง'}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-white/8 pt-2">
                      <label className="flex cursor-pointer items-center gap-1.5 text-slate-200">
                        <input
                          type="checkbox"
                          checked={separateBackingVocals}
                          onChange={(e) => setSeparateBackingVocals(e.target.checked)}
                          className="h-3.5 w-3.5 accent-emerald-400"
                        />
                        แยกเสียงหลักออกจากคอรัสก่อนแปลง (เนียนขึ้นมากสำหรับเพลงมีคอรัส)
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5 text-slate-200">
                        <input
                          type="checkbox"
                          checked={matchLoudness}
                          onChange={(e) => setMatchLoudness(e.target.checked)}
                          className="h-3.5 w-3.5 accent-cyan-400"
                        />
                        ปรับความดัง-เบาอัตโนมัติให้เท่าต้นฉบับ
                      </label>
                    </div>
                  </div>

                  {convertDisabledReason && (
                    <p className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                      {convertDisabledReason}
                    </p>
                  )}
                </div>
              )}

              {/* Already generated voice covers for the playing song (multi-version v1, v2, v3...) */}
              {existingCovers.length > 0 && (
                <div className="mt-3 space-y-2 border-t border-white/10 pt-3">
                  <p className="text-xs font-semibold text-fuchsia-200">
                    เวอร์ชัน AI Voice ของเพลงนี้ ({existingCovers.length} เวอร์ชัน — แปลงซ้ำหรือปรับคีย์เพื่อเพิ่ม v2, v3 และสลับเทียบหรือลบได้เลย):
                  </p>
                  {existingCovers.map((cov) => {
                    const coverKey = getVoiceCoverKey(cov);
                    const ver = cov.version ?? 1;
                    const isActive = activeVoiceId === coverKey;
                    const isConfirmingDel = confirmDeleteCoverKey === coverKey;
                    const isDeleting = deletingCoverKey === coverKey;
                    const createdClock = cov.createdAt
                      ? new Date(cov.createdAt).toLocaleTimeString('th-TH', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : null;

                    return (
                      <div
                        key={coverKey}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#131722] px-3 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                          <span className="font-bold text-white">{cov.voiceName}</span>
                          <span className="rounded-md bg-fuchsia-500/25 px-1.5 py-0.5 font-mono-tech text-xs font-bold text-fuchsia-200">
                            v{ver}
                          </span>
                          <span className="font-mono-tech text-xs text-slate-300">
                            pitch {cov.pitchShift >= 0 ? `+${cov.pitchShift}` : cov.pitchShift} st
                          </span>
                          {typeof cov.indexRate === 'number' && (
                            <span className="font-mono-tech text-xs text-slate-400">
                              idx {cov.indexRate.toFixed(2)}
                            </span>
                          )}
                          {(cov.separateBackingVocals || cov.matchLoudness) && (
                            <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-xs font-semibold text-emerald-300">
                              {cov.separateBackingVocals && cov.matchLoudness
                                ? 'แยกคอรัส+บาลานซ์ ✓'
                                : cov.separateBackingVocals
                                  ? 'แยกคอรัส ✓'
                                  : 'บาลานซ์ ✓'}
                            </span>
                          )}
                          {createdClock && (
                            <span className="font-mono-tech text-xs text-slate-500">
                              {createdClock}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              onSelectVoice(isActive ? null : coverKey);
                              dialogRef.current?.close();
                            }}
                            className={`rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                              isActive
                                ? 'bg-emerald-500 text-slate-950'
                                : 'bg-fuchsia-500/20 text-fuchsia-200 hover:bg-fuchsia-500/35'
                            }`}
                          >
                            {isActive ? 'กำลังเปิดในแทร็ก AI (คลิกปิด)' : 'โหลดเข้าแทร็ก AI'}
                          </button>
                          <button
                            type="button"
                            onClick={() => onExportFullCover(coverKey, 'mp3')}
                            className="inline-flex items-center gap-1 rounded-lg bg-white/8 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:bg-white/15"
                          >
                            <Download className="h-3 w-3" />
                            MP3
                          </button>
                          <button
                            type="button"
                            onClick={() => onExportFullCover(coverKey, 'flac')}
                            className="inline-flex items-center gap-1 rounded-lg bg-white/8 px-2.5 py-1 text-xs font-semibold text-amber-200 hover:bg-white/15"
                          >
                            <Download className="h-3 w-3" />
                            FLAC
                          </button>
                          {cov.fullCoverUrl && (
                            <a
                              href={cov.fullCoverUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30"
                              title={cov.fullCoverName || 'เปิดไฟล์เพลงเต็มบน Google Drive'}
                            >
                              <ExternalLink className="h-3 w-3" />
                              Drive
                            </a>
                          )}
                          {onDeleteVoiceCover &&
                            (isConfirmingDel ? (
                              <div className="inline-flex items-center gap-1 rounded-lg border border-rose-400/40 bg-rose-500/15 px-2 py-0.5">
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => void handleDeleteCover(coverKey)}
                                  className="text-xs font-bold text-rose-200 hover:text-white disabled:opacity-50"
                                >
                                  {isDeleting ? 'กำลังลบ...' : 'ยืนยันลบ'}
                                </button>
                                <span className="text-slate-500">/</span>
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => setConfirmDeleteCoverKey(null)}
                                  className="text-xs text-slate-300 hover:text-white"
                                >
                                  ยกเลิก
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteCoverKey(coverKey)}
                                className="rounded-lg bg-rose-500/15 p-1.5 text-rose-300 transition hover:bg-rose-500/30"
                                title={`ลบเวอร์ชัน v${ver} (ลบทั้งใน Supabase และ Google Drive)`}
                                aria-label={`ลบเวอร์ชัน v${ver}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Voice Models List */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-display text-xs font-bold uppercase tracking-wider text-slate-300">
                  คลังโมเดลเสียงทั้งหมด ({voices.length})
                </h2>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={pullingFromDrive}
                    onClick={() => void handlePullFromDrive()}
                    className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/35 bg-cyan-500/12 px-2.5 py-1 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/20 disabled:opacity-50"
                  >
                    {pullingFromDrive ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Cloud className="h-3 w-3" />
                    )}
                    {pullingFromDrive ? 'กำลังดึงจาก Drive...' : 'ดึงโมเดลจาก Drive'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void fetchVoices()}
                    className="text-xs text-cyan-300 underline hover:text-cyan-200"
                  >
                    รีเฟรช
                  </button>
                </div>
              </div>

              {voices.length === 0 ? (
                <p className="rounded-xl border border-white/10 bg-white/5 p-4 text-center text-xs text-slate-400">
                  ยังไม่มีโมเดลเสียงในเครื่อง
                </p>
              ) : (
                <div className="space-y-2">
                  {voices.map((v) => (
                    <div
                      key={v.id}
                      className="rounded-xl border border-white/10 bg-[#181e2d] p-3 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-bold text-white">{v.name}</span>
                            <span
                              className={`rounded-full px-2 py-0.5 font-mono-tech text-[10px] font-bold ${
                                v.status === 'ready'
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : v.status === 'training'
                                    ? 'bg-amber-500/20 text-amber-200 animate-pulse'
                                    : 'bg-rose-500/20 text-rose-200'
                              }`}
                            >
                              {v.status === 'ready'
                                ? 'READY'
                                : v.status === 'training'
                                  ? `TRAINING ${v.progressPct}%`
                                  : 'FAILED'}
                            </span>
                            <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono-tech text-[10px] text-slate-300">
                              {v.source === 'imported' ? '.pth Import' : `${v.epochs} Epochs`}
                            </span>
                            {(v.cleanedWith || v.autoCleanup) && (
                              <span
                                className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-200"
                                title={v.cleanedWith || 'UVR5 AI De-Noise + De-Reverb'}
                              >
                                De-Noise + De-Reverb
                              </span>
                            )}
                            {v.driveBackup?.folderUrl && (
                              <a
                                href={v.driveBackup.folderUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/30"
                                title="เปิดโฟลเดอร์โมเดลเสียงบน Google Drive 5TB"
                              >
                                <Cloud className="h-3 w-3" />
                                Drive 5TB ✓
                              </a>
                            )}
                          </div>
                          <p className="mt-1 text-[11px] text-slate-400">
                            {v.stage}
                            {v.datasetDurationSec > 0
                              ? ` • ชุดเสียง ${(v.datasetDurationSec / 60).toFixed(1)} นาที`
                              : ''}
                          </p>
                          {v.errorMessage && (
                            <p className="mt-1 text-[11px] text-rose-300">{v.errorMessage}</p>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {v.status === 'ready' && !v.driveBackup?.folderUrl && (
                            <button
                              type="button"
                              disabled={syncingDriveVoiceId === v.id}
                              onClick={() => void handleSyncVoiceDrive(v)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-bold text-emerald-200 transition hover:bg-emerald-500/30 disabled:opacity-40"
                              title="สำรองโมเดลเสียง .pth/.index ขึ้น Google Drive 5TB"
                            >
                              {syncingDriveVoiceId === v.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Cloud className="h-3.5 w-3.5" />
                              )}
                              ซิงก์ขึ้น Drive
                            </button>
                          )}
                          {v.status === 'failed' && v.canResume && (
                            <button
                              type="button"
                              disabled={
                                Boolean(statusData?.active?.training_voice_id) ||
                                resumingVoiceId === v.id
                              }
                              onClick={() => void handleResumeVoice(v)}
                              className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-bold text-amber-200 transition hover:bg-amber-500/35 disabled:opacity-40"
                              title="เทรนต่อจากไฟล์เสียงเดิมที่บันทึกไว้แล้ว"
                            >
                              {resumingVoiceId === v.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="h-3.5 w-3.5" />
                              )}
                              เทรนต่อจากไฟล์เดิม
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={v.status === 'training'}
                            onClick={() => void handleDeleteVoice(v)}
                            className="rounded-lg bg-rose-500/15 p-1.5 text-rose-300 hover:bg-rose-500/30 disabled:opacity-30"
                            title="ลบโมเดลเสียงนี้"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>

                      {v.status === 'training' && (
                        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-black/50">
                          <div
                            className="h-full rounded-full bg-gradient-to-r from-fuchsia-500 to-amber-400 transition-all duration-300"
                            style={{ width: `${Math.max(5, v.progressPct)}%` }}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: Import .pth / .index */}
        {tab === 'import' && (
          <form onSubmit={(e) => void handleImportSubmit(e)} className="space-y-4">
            <div className="rounded-xl border border-white/10 bg-white/5 p-3.5 text-xs text-slate-300">
              รองรับไฟล์โมเดล <strong>RVC v2 (.pth)</strong> และ <strong>FAISS Index (.index)</strong>{' '}
              ที่เทรนจาก Applio, RVC-WebUI, Google Colab หรือ Weights.gg — โยนเข้าเครื่องแล้วใช้ร้องแทนนักร้องได้ทันที!
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-200">
                ชื่อโปรไฟล์เสียง
              </label>
              <input
                type="text"
                value={importName}
                onChange={(e) => setImportName(e.target.value)}
                placeholder="เช่น เสียงกอล์ฟ v2"
                className="w-full rounded-xl border border-white/15 bg-[#0f131d] px-3.5 py-2.5 text-sm text-white"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-fuchsia-400/40 bg-fuchsia-500/5 p-5 text-center transition hover:bg-fuchsia-500/10">
                <Upload className="mb-2 h-6 w-6 text-fuchsia-300" />
                <span className="text-xs font-bold text-white">
                  {pthFile ? pthFile.name : 'เลือกไฟล์โมเดล .pth (จำเป็น)'}
                </span>
                <span className="mt-1 text-[11px] text-slate-400">ขนาดปกติ ~50–60 MB</span>
                <input
                  type="file"
                  accept=".pth"
                  className="hidden"
                  onChange={(e) => setPthFile(e.target.files?.[0] || null)}
                />
              </label>

              <label className="flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-cyan-400/35 bg-cyan-500/5 p-5 text-center transition hover:bg-cyan-500/10">
                <FileAudio className="mb-2 h-6 w-6 text-cyan-300" />
                <span className="text-xs font-bold text-white">
                  {indexFile ? indexFile.name : 'เลือกไฟล์ .index (ไม่บังคับ แต่แนะนำ)'}
                </span>
                <span className="mt-1 text-[11px] text-slate-400">ช่วยให้โทนเสียงเหมือนจริงมากขึ้น</span>
                <input
                  type="file"
                  accept=".index"
                  className="hidden"
                  onChange={(e) => setIndexFile(e.target.files?.[0] || null)}
                />
              </label>
            </div>

            <button
              type="submit"
              disabled={!pthFile || submittingImport}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-fuchsia-500 px-4 py-3 text-sm font-bold text-white shadow-lg transition hover:bg-fuchsia-400 disabled:opacity-40"
            >
              {submittingImport ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              นำเข้าโมเดลเสียงเข้าคลังทันที
            </button>
          </form>
        )}

        {/* TAB 3: Train Voice Model (5-15 min audio) */}
        {tab === 'train' && (
          <form onSubmit={(e) => void handleTrainSubmit(e)} className="space-y-4">
            <div className="rounded-xl border border-cyan-400/30 bg-cyan-500/10 p-3.5 text-xs text-cyan-100">
              <strong>เคล็ดลับเพื่อให้เสียงร้องเนียนเหมือนจริง:</strong> อัดเสียงพูดและร้องเพลงของคุณในห้องเงียบ{' '}
              <strong>ไม่มีเสียงดนตรีแทรก</strong> รวมความยาวประมาณ <strong>5–15 นาที</strong> (ส่งได้หลายไฟล์พร้อมกัน)
              เทรนครั้งเดียวบน <strong>GTX 1060 6GB</strong> เก็บไว้ใช้ร้องแทนนักร้องได้ทุกเพลงตลอดชีพ!
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-200">
                  ชื่อโมเดลเสียงของคุณ
                </label>
                <input
                  type="text"
                  value={trainName}
                  onChange={(e) => setTrainName(e.target.value)}
                  placeholder="เช่น เสียงของฉัน"
                  className="w-full rounded-xl border border-white/15 bg-[#0f131d] px-3.5 py-2 text-sm text-white"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-200">
                  ระดับความละเอียด (Epochs)
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  {[
                    { ep: 100, label: '100 (เร็ว)' },
                    { ep: 150, label: '150 (แนะนำ)' },
                    { ep: 250, label: '250 (เนียนสุด)' },
                  ].map((opt) => (
                    <button
                      key={opt.ep}
                      type="button"
                      onClick={() => setTrainEpochs(opt.ep)}
                      className={`rounded-xl px-2 py-2 text-[11px] font-bold transition ${
                        trainEpochs === opt.ep
                          ? 'bg-[#ff5a1f] text-white'
                          : 'bg-white/8 text-slate-300 hover:bg-white/15'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Automatic UVR5 De-Noise + De-Reverb Toggle */}
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs">
              <input
                type="checkbox"
                checked={autoCleanup}
                onChange={(e) => setAutoCleanup(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-400"
              />
              <div>
                <span className="font-bold text-emerald-100">
                  ล้างเสียงรบกวน & เสียงก้องอัตโนมัติก่อนเทรน (UVR5 AI De-Noise + De-Reverb)
                </span>
                <p className="mt-0.5 text-[11px] text-slate-300">
                  ตัดเสียงแอร์ พัดลม ลม นก และเสียงสะท้อนห้องออกอัตโนมัติ โดยยังคงเนื้อเสียงร้องชัดๆ ไว้ครบ
                </p>
              </div>
            </label>

            {/* Microphone Selector (when on localhost / HTTPS) */}
            {!localhostUpgradeUrl && audioDevices.length > 0 && (
              <div className="rounded-xl border border-white/10 bg-black/25 px-3.5 py-2.5 text-xs">
                <label className="mb-1 block font-semibold text-slate-200">
                  เลือกไมโครโฟนที่จะใช้อัดเสียง
                </label>
                <select
                  value={selectedDeviceId}
                  disabled={isRecording}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                  className="w-full rounded-lg border border-white/15 bg-[#0f131d] px-3 py-1.5 text-xs text-white disabled:opacity-50"
                >
                  {audioDevices.map((dev, idx) => (
                    <option key={dev.deviceId || idx} value={dev.deviceId}>
                      {dev.label || `ไมโครโฟน #${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Upload files OR record directly via mic */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-white/25 bg-white/5 p-5 text-center transition hover:bg-white/10">
                <Upload className="mb-2 h-6 w-6 text-amber-300" />
                <span className="text-xs font-bold text-white">
                  อัปโหลดไฟล์เสียง (WAV / MP3 / M4A / FLAC)
                </span>
                <span className="mt-1 text-[11px] text-slate-400">
                  เลือกได้หลายไฟล์พร้อมกัน (รวม 5–15 นาที)
                </span>
                <input
                  type="file"
                  accept="audio/*,.wav,.mp3,.m4a,.flac,.ogg,.webm"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = Array.from(e.target.files || []);
                    addTrainFiles(picked);
                    e.target.value = '';
                  }}
                />
              </label>

              {localhostUpgradeUrl ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-amber-400/40 bg-amber-500/10 p-4 text-center">
                  <Mic className="mb-1.5 h-6 w-6 text-amber-300" />
                  <p className="text-xs font-bold text-amber-100">
                    Chrome บล็อกไมค์บนลิงก์ LAN HTTP
                  </p>
                  <p className="mt-1 text-[11px] text-slate-300">
                    ถ้าเปิดบนคอมเครื่องนี้ กดปุ่มด้านล่างเพื่อสลับไป localhost (สิทธิ์ห้องเดิมยังอยู่ครบ + ปลดล็อกไมค์และ Pitch เต็มระบบ!)
                  </p>
                  <a
                    href={localhostUpgradeUrl}
                    className="mt-2.5 inline-flex items-center gap-1 rounded-xl bg-amber-400 px-3.5 py-2 text-xs font-bold text-slate-950 shadow hover:bg-amber-300"
                  >
                    สลับเปิดบน localhost:3000 เพื่ออัดไมค์ทันที →
                  </a>
                  <p className="mt-1.5 text-[10px] text-slate-400">
                    (หรืออัดด้วยแอปบันทึกเสียงในเครื่องแล้วกดอัปโหลดฝั่งซ้ายได้เลย)
                  </p>
                </div>
              ) : (
                <div
                  className={`flex flex-col items-center justify-center rounded-2xl border p-4 text-center transition ${
                    isRecording
                      ? 'border-rose-400 bg-rose-500/15 text-rose-100'
                      : 'border-white/20 bg-white/5 text-slate-200 hover:bg-white/10'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void handleStartStopRecording()}
                    className="flex w-full flex-col items-center justify-center"
                  >
                    {isRecording ? (
                      <>
                        <Square className="mb-1.5 h-6 w-6 text-rose-400" />
                        <span className="text-xs font-bold">
                          กำลังอัดเสียง ({Math.floor(recordSeconds / 60)}:
                          {String(recordSeconds % 60).padStart(2, '0')}) — กดเพื่อหยุด
                        </span>
                      </>
                    ) : (
                      <>
                        <Mic className="mb-1.5 h-6 w-6 text-cyan-300" />
                        <span className="text-xs font-bold">อัดเสียงสดจากไมโครโฟน</span>
                        <span className="mt-1 text-[11px] text-slate-400">
                          พร้อมใช้งาน (ดูแถบเสียงสีเขียวขณะอัด)
                        </span>
                      </>
                    )}
                  </button>

                  {isRecording && (
                    <div className="mt-3 w-full space-y-1.5">
                      <div className="flex items-center justify-between text-[10px] text-slate-300">
                        <span>ระดับเสียงเข้าไมค์</span>
                        <span className="font-mono-tech font-bold text-emerald-300">
                          {micLevel}%
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-black/60">
                        <div
                          className={`h-full rounded-full transition-[width] duration-75 ${
                            micLevel > 75
                              ? 'bg-rose-400'
                              : micLevel >= 4
                                ? 'bg-emerald-400'
                                : 'bg-slate-500'
                          }`}
                          style={{ width: `${Math.max(2, micLevel)}%` }}
                        />
                      </div>
                      {micSilentWarning && (
                        <p className="animate-pulse text-[11px] font-bold text-rose-300">
                          ยังไม่ได้ยินเสียงเข้าไมค์! ลองเปลี่ยนไมโครโฟนด้านบน หรือเช็กปุ่ม Mute ที่สายไมค์
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {trainClips.length > 0 && (
              <div className="rounded-xl border border-white/10 bg-black/30 p-3 text-xs">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold text-slate-200">
                    ไฟล์เสียงที่เตรียมเทรน ({trainClips.length} ไฟล์) — กดฟังเช็กความชัดก่อนเทรนได้ครับ
                  </span>
                  <button
                    type="button"
                    onClick={clearTrainClips}
                    className="text-[11px] text-rose-300 underline"
                  >
                    ล้างรายการ
                  </button>
                </div>
                <ul className="max-h-48 space-y-2 overflow-y-auto pr-1 text-[11px] text-slate-300">
                  {trainClips.map((item) => (
                    <li
                      key={item.id}
                      className="rounded-lg border border-white/10 bg-[#131722] p-2"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-white">{item.file.name}</span>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono-tech text-slate-400">
                            {(item.file.size / (1024 * 1024)).toFixed(1)} MB
                          </span>
                          <button
                            type="button"
                            onClick={() => removeTrainClip(item.id)}
                            className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-bold text-rose-200 hover:bg-rose-500/35"
                            title="ลบคลิปนี้"
                          >
                            ลบ
                          </button>
                        </div>
                      </div>
                      <audio controls preload="metadata" src={item.url} className="h-8 w-full" />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <button
              type="submit"
              disabled={trainClips.length === 0 || submittingTrain || isRecording}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#ff5a1f] to-fuchsia-500 px-4 py-3 text-sm font-bold text-white shadow-lg transition hover:brightness-110 disabled:opacity-40"
            >
              {submittingTrain ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              เริ่มเทรนโมเดลเสียงของฉันด้วย GTX 1060
            </button>
          </form>
        )}
      </div>
    </dialog>
  );
}
