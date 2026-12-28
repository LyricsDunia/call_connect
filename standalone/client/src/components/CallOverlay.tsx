import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Phone, PhoneOff, Mic, MicOff, Video, VideoOff } from 'lucide-react';
import { useCallContext } from '@/contexts/CallContext';
import { cn } from '@/lib/utils';
import { getAvatarUrl } from '@/lib/avatar';
import { summarizeTrack, traceEvent } from '@/lib/trace';

function VideoBox({
  stream,
  muted = false,
  className,
  mirror = false,
  label = 'video',
}: {
  stream: MediaStream | null;
  muted?: boolean;
  className?: string;
  mirror?: boolean;
  label?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!stream) {
      el.srcObject = null;
      return;
    }
    el.srcObject = stream;
    traceEvent('videobox_attach', {
      label,
      muted,
      tracks: stream.getTracks().map(summarizeTrack),
    });

    const tryPlay = (reason: string) => {
      el.play()
        .then(() => {
          traceEvent('videobox_play_ok', {
            label,
            reason,
            videoWidth: el.videoWidth,
            videoHeight: el.videoHeight,
            readyState: el.readyState,
          });
        })
        .catch((e: Error) => {
          console.warn('[VideoBox] play error', e);
          traceEvent(
            'videobox_play_error',
            {
              label,
              reason,
              errorName: e?.name,
              errorMessage: e?.message,
              muted: el.muted,
            },
            true,
          );
        });
    };

    tryPlay('mount');
    const onAdd = () => tryPlay('addtrack');
    const onLoadedMeta = () =>
      traceEvent('videobox_loadedmetadata', {
        label,
        videoWidth: el.videoWidth,
        videoHeight: el.videoHeight,
        readyState: el.readyState,
      });
    const onPlaying = () =>
      traceEvent('videobox_playing', {
        label,
        videoWidth: el.videoWidth,
        videoHeight: el.videoHeight,
      });
    const onStalled = () => traceEvent('videobox_stalled', { label, readyState: el.readyState });
    const onPause = () => traceEvent('videobox_pause', { label, readyState: el.readyState });

    stream.addEventListener('addtrack', onAdd);
    el.addEventListener('loadedmetadata', onLoadedMeta);
    el.addEventListener('playing', onPlaying);
    el.addEventListener('stalled', onStalled);
    el.addEventListener('pause', onPause);
    return () => {
      stream.removeEventListener('addtrack', onAdd);
      el.removeEventListener('loadedmetadata', onLoadedMeta);
      el.removeEventListener('playing', onPlaying);
      el.removeEventListener('stalled', onStalled);
      el.removeEventListener('pause', onPause);
    };
  }, [stream, label, muted]);

  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted={muted}
      className={cn(mirror && '[transform:scaleX(-1)]', className)}
    />
  );
}

function AudioBox({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!stream) {
      el.srcObject = null;
      setBlocked(false);
      return;
    }
    el.muted = false;
    el.volume = 1;
    el.srcObject = stream;
    traceEvent('audiobox_attach', {
      tracks: stream.getTracks().map(summarizeTrack),
    });

    const tryPlay = (reason: string) => {
      el.muted = false;
      el.volume = 1;
      el.play()
        .then(() => {
          setBlocked(false);
          traceEvent('audiobox_play_ok', { reason, readyState: el.readyState });
        })
        .catch((e: Error) => {
          console.warn('[AudioBox] play error', e);
          if (e?.name === 'NotAllowedError') {
            setBlocked(true);
          }
          traceEvent(
            'audiobox_play_error',
            { reason, errorName: e?.name, errorMessage: e?.message },
            true,
          );
        });
    };

    const onTrackUnmute = () => {
      if (el.paused) tryPlay('track_unmute');
    };
    const attachTrackListeners = (tracks: MediaStreamTrack[]) => {
      tracks.forEach((t) => t.addEventListener('unmute', onTrackUnmute));
    };
    const onAdd = (ev: MediaStreamTrackEvent) => {
      ev.track.addEventListener('unmute', onTrackUnmute);
      tryPlay('addtrack');
    };
    const onPause = () => {
      traceEvent('audiobox_pause', { readyState: el.readyState });
    };
    const onPlaying = () => {
      setBlocked(false);
      traceEvent('audiobox_playing', { readyState: el.readyState });
    };

    attachTrackListeners(stream.getAudioTracks());
    tryPlay('mount');
    stream.addEventListener('addtrack', onAdd);
    el.addEventListener('pause', onPause);
    el.addEventListener('playing', onPlaying);
    return () => {
      stream.getAudioTracks().forEach((t) => t.removeEventListener('unmute', onTrackUnmute));
      stream.removeEventListener('addtrack', onAdd);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('playing', onPlaying);
    };
  }, [stream]);

  const handleEnableAudio = () => {
    const el = ref.current;
    if (!el) return;
    el.muted = false;
    el.volume = 1;
    el.play()
      .then(() => {
        setBlocked(false);
        traceEvent('audiobox_play_ok', { reason: 'user_tap', readyState: el.readyState });
      })
      .catch((e: Error) => {
        traceEvent(
          'audiobox_play_error',
          { reason: 'user_tap', errorName: e?.name, errorMessage: e?.message },
          true,
        );
      });
  };

  return (
    <>
      <audio ref={ref} autoPlay playsInline aria-hidden="true" />
      {blocked && (
        <button
          onClick={handleEnableAudio}
          className="fixed top-6 left-1/2 -translate-x-1/2 z-40 px-4 py-2 rounded-full bg-yellow-500 text-black text-sm font-medium shadow-lg hover:bg-yellow-400 transition-colors"
        >
          Tap to enable audio
        </button>
      )}
    </>
  );
}

function AudioBars({ active }: { active: boolean }) {
  return (
    <div className="flex items-end gap-[3px] h-6">
      {[0.4, 0.7, 1, 0.6, 0.8].map((h, i) => (
        <motion.div
          key={i}
          className="w-1 rounded-full bg-green-400"
          animate={active ? { scaleY: [h, 1, h * 0.5, 1, h] } : { scaleY: 0.15 }}
          transition={{ repeat: Infinity, duration: 0.8 + i * 0.1, ease: 'easeInOut' }}
          style={{ height: '100%', transformOrigin: 'bottom' }}
        />
      ))}
    </div>
  );
}

function CallTypeBadge({ type }: { type: 'video' | 'audio' }) {
  return (
    <span className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/20 text-white/60 text-xs font-medium">
      {type === 'audio' ? <Mic className="w-3 h-3" /> : <Video className="w-3 h-3" />}
      {type === 'audio' ? 'Voice Call' : 'Video Call'}
    </span>
  );
}

export function CallOverlay() {
  const {
    callState,
    callType,
    remoteUser,
    localStream,
    remoteStream,
    isPeerConnected,
    isMicMuted,
    isCameraOff,
    acceptCall,
    rejectCall,
    endCall,
    toggleMic,
    toggleCamera,
  } = useCallContext();

  const [hasRemoteVideo, setHasRemoteVideo] = useState(false);
  useEffect(() => {
    if (!remoteStream) {
      setHasRemoteVideo(false);
      return;
    }
    const check = () => {
      const has = remoteStream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled);
      setHasRemoteVideo(has);
      traceEvent('overlay_remote_video_check', {
        hasRemoteVideo: has,
        tracks: remoteStream.getTracks().map(summarizeTrack),
      });
    };
    check();
    remoteStream.addEventListener('addtrack', check);
    remoteStream.addEventListener('removetrack', check);
    return () => {
      remoteStream.removeEventListener('addtrack', check);
      remoteStream.removeEventListener('removetrack', check);
    };
  }, [remoteStream]);

  const hasLocalVideo =
    !isCameraOff &&
    localStream?.getVideoTracks().some((t) => t.enabled && t.readyState === 'live');

  if (callState === 'idle') return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-background/95 backdrop-blur-3xl overflow-hidden"
      >
        {callState === 'active' && (
          <>
            {callType === 'video' && (
              <div className="relative w-full h-full flex flex-col bg-black">
                <div className="absolute inset-0">
                  {remoteStream ? (
                    <>
                      <VideoBox
                        stream={remoteStream}
                        label="remote"
                        className={cn(
                          'w-full h-full object-contain transition-opacity duration-500',
                          hasRemoteVideo ? 'opacity-100' : 'opacity-0 pointer-events-none',
                        )}
                      />
                      <div
                        className={cn(
                          'absolute inset-0 flex flex-col items-center justify-center bg-gray-900 gap-4 transition-opacity duration-500',
                          hasRemoteVideo ? 'opacity-0 pointer-events-none' : 'opacity-100',
                        )}
                      >
                        <img
                          src={getAvatarUrl(remoteUser?.username || '')}
                          alt={remoteUser?.username}
                          className="w-24 h-24 rounded-full border-2 border-white/20 object-cover shadow-2xl"
                        />
                        <p className="text-lg font-medium text-white/60">{remoteUser?.username}</p>
                        <p className="text-sm text-white/30">Camera off</p>
                      </div>
                    </>
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-gray-900 gap-4">
                      <img
                        src={getAvatarUrl(remoteUser?.username || '')}
                        alt={remoteUser?.username}
                        className="w-24 h-24 rounded-full border-2 border-white/20 object-cover shadow-2xl"
                      />
                      <p className="text-lg font-medium text-white/60">{remoteUser?.username}</p>
                      <div className="flex items-center gap-2 text-white/30 text-sm">
                        <span className="w-2 h-2 rounded-full bg-yellow-400 animate-pulse" />
                        Connecting…
                      </div>
                    </div>
                  )}
                </div>

                <div className="absolute top-0 inset-x-0 p-6 bg-gradient-to-b from-black/70 to-transparent z-10 flex justify-between items-center">
                  <div className="flex items-center gap-3">
                    <div
                      className={cn(
                        'w-3 h-3 rounded-full animate-pulse',
                        isPeerConnected
                          ? 'bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.8)]'
                          : 'bg-yellow-400 shadow-[0_0_8px_rgba(250,204,21,0.8)]',
                      )}
                    />
                    <span className="text-xl font-semibold text-white">{remoteUser?.username}</span>
                    {!isPeerConnected && (
                      <span className="text-xs text-white/60">Connecting…</span>
                    )}
                  </div>
                  <CallTypeBadge type={callType} />
                </div>

                <motion.div
                  initial={{ scale: 0.8, opacity: 0, y: 40 }}
                  animate={{ scale: 1, opacity: 1, y: 0 }}
                  transition={{ delay: 0.4, type: 'spring' }}
                  className="absolute bottom-28 right-4 w-28 h-40 sm:w-40 sm:h-56 rounded-2xl overflow-hidden border-2 border-white/20 shadow-2xl z-20 bg-gray-900"
                >
                  {localStream && hasLocalVideo ? (
                    <VideoBox stream={localStream} muted mirror label="local" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-gray-800 text-white/30 gap-2">
                      <VideoOff className="w-6 h-6" />
                      <span className="text-xs">Camera off</span>
                    </div>
                  )}
                </motion.div>

                <div className="absolute bottom-6 inset-x-0 flex justify-center items-center gap-5 z-30">
                  <button
                    onClick={toggleMic}
                    title={isMicMuted ? 'Unmute' : 'Mute'}
                    className={cn(
                      'p-4 rounded-full shadow-lg transition-all duration-200 hover:scale-110 active:scale-95',
                      isMicMuted ? 'bg-white/20 text-white backdrop-blur' : 'bg-white text-black',
                    )}
                  >
                    {isMicMuted ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
                  </button>
                  <button
                    onClick={endCall}
                    title="Hang up"
                    className="p-5 rounded-full bg-red-600 text-white shadow-xl shadow-red-600/40 transition-all duration-200 hover:scale-110 hover:bg-red-500 active:scale-95"
                  >
                    <PhoneOff className="w-7 h-7" />
                  </button>
                  <button
                    onClick={toggleCamera}
                    title={isCameraOff ? 'Camera on' : 'Camera off'}
                    className={cn(
                      'p-4 rounded-full shadow-lg transition-all duration-200 hover:scale-110 active:scale-95',
                      isCameraOff ? 'bg-white/20 text-white backdrop-blur' : 'bg-white text-black',
                    )}
                  >
                    {isCameraOff ? <VideoOff className="w-6 h-6" /> : <Video className="w-6 h-6" />}
                  </button>
                </div>
              </div>
            )}

            {callType === 'audio' && (
              <div className="relative w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-gray-950 to-gray-900">
                <AudioBox stream={remoteStream} />
                <motion.div
                  animate={{ scale: [1, 1.15, 1], opacity: [0.2, 0.35, 0.2] }}
                  transition={{ repeat: Infinity, duration: 3, ease: 'easeInOut' }}
                  className="absolute w-80 h-80 rounded-full bg-primary/20 blur-3xl"
                />
                <div className="relative z-10 flex flex-col items-center gap-8">
                  <div className="relative">
                    <motion.div
                      animate={{ scale: [1, 1.4, 1], opacity: [0.3, 0, 0.3] }}
                      transition={{ repeat: Infinity, duration: 2.5 }}
                      className="absolute inset-0 rounded-full bg-primary/40 blur-lg"
                    />
                    <img
                      src={getAvatarUrl(remoteUser?.username || '')}
                      alt={remoteUser?.username}
                      className="relative w-36 h-36 rounded-full border-4 border-white/20 object-cover shadow-2xl z-10"
                    />
                    <div className="absolute -bottom-4 left-1/2 -translate-x-1/2">
                      <AudioBars active={isPeerConnected && !isMicMuted && !!remoteStream} />
                    </div>
                  </div>
                  <div className="text-center mt-4">
                    <p className="text-3xl font-bold text-white">{remoteUser?.username}</p>
                    <div className="flex items-center justify-center gap-2 mt-2">
                      <div
                        className={cn(
                          'w-2 h-2 rounded-full animate-pulse',
                          isPeerConnected ? 'bg-green-500' : 'bg-yellow-400',
                        )}
                      />
                      <span className="text-white/50 text-sm">
                        {isPeerConnected ? 'Voice call connected' : 'Connecting…'}
                      </span>
                    </div>
                  </div>
                  <CallTypeBadge type="audio" />
                </div>
                <div className="absolute bottom-10 inset-x-0 flex justify-center items-center gap-6 z-30">
                  <button
                    onClick={toggleMic}
                    title={isMicMuted ? 'Unmute' : 'Mute'}
                    className={cn(
                      'p-4 rounded-full shadow-lg transition-all duration-200 hover:scale-110 active:scale-95',
                      isMicMuted
                        ? 'bg-white/20 text-white backdrop-blur ring-2 ring-white/30'
                        : 'bg-white text-black',
                    )}
                  >
                    {isMicMuted ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
                  </button>
                  <button
                    onClick={endCall}
                    title="Hang up"
                    className="p-5 rounded-full bg-red-600 text-white shadow-xl shadow-red-600/40 transition-all duration-200 hover:scale-110 hover:bg-red-500 active:scale-95"
                  >
                    <PhoneOff className="w-7 h-7" />
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {callState === 'calling' && (
          <div className="flex flex-col items-center justify-center text-center gap-8 px-6">
            <div className="relative">
              <motion.div
                animate={{ scale: [1, 1.6, 1], opacity: [0.4, 0, 0.4] }}
                transition={{ repeat: Infinity, duration: 2 }}
                className="absolute inset-0 rounded-full bg-primary/30 blur-xl"
              />
              <img
                src={getAvatarUrl(remoteUser?.username || '')}
                alt={remoteUser?.username}
                className="relative w-32 h-32 rounded-full border-4 border-white/20 object-cover shadow-2xl z-10"
              />
            </div>
            <div className="flex flex-col gap-2">
              <p className="text-3xl font-bold text-white tracking-tight">{remoteUser?.username}</p>
              <p className="text-white/40 text-sm font-medium tracking-wide uppercase">Calling…</p>
            </div>
            <CallTypeBadge type={callType} />
            <button
              onClick={endCall}
              title="Cancel call"
              className="mt-6 p-5 rounded-full bg-red-600 text-white shadow-xl shadow-red-600/40 transition-all duration-200 hover:scale-110 hover:bg-red-500 active:scale-95"
            >
              <PhoneOff className="w-7 h-7" />
            </button>
          </div>
        )}

        {callState === 'receiving' && (
          <div className="flex flex-col items-center justify-center text-center gap-8 px-6">
            <div className="relative">
              <motion.div
                animate={{ scale: [1, 1.5, 1], opacity: [0.3, 0, 0.3] }}
                transition={{ repeat: Infinity, duration: 2 }}
                className="absolute inset-0 rounded-full bg-primary/30 blur-xl"
              />
              <img
                src={getAvatarUrl(remoteUser?.username || '')}
                alt={remoteUser?.username}
                className="relative w-32 h-32 rounded-full border-4 border-white/20 object-cover shadow-2xl z-10 animate-bounce"
              />
            </div>
            <div className="flex flex-col gap-2">
              <p className="text-3xl font-bold text-white tracking-tight">{remoteUser?.username}</p>
              <p className="text-white/40 text-sm font-medium tracking-wide uppercase">Incoming Call…</p>
            </div>
            <CallTypeBadge type={callType} />
            <div className="flex gap-6 mt-6">
              <button
                onClick={rejectCall}
                title="Decline"
                className="p-5 rounded-full bg-red-600 text-white shadow-xl shadow-red-600/40 transition-all duration-200 hover:scale-110 hover:bg-red-500 active:scale-95"
              >
                <PhoneOff className="w-7 h-7" />
              </button>
              <button
                onClick={acceptCall}
                title="Accept"
                className="p-5 rounded-full bg-green-500 text-white shadow-xl shadow-green-500/40 transition-all duration-200 hover:scale-110 hover:bg-green-400 active:scale-95"
              >
                <Phone className="w-7 h-7" />
              </button>
            </div>
          </div>
        )}
      </motion.div>
    </AnimatePresence>
  );
};
