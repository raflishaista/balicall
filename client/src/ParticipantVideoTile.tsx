import {
  isTrackReference, ParticipantTile, VideoTrack, useIsMuted, useIsSpeaking,
} from '@livekit/components-react';
import type { TrackReferenceOrPlaceholder } from '@livekit/components-react';
import { useState } from 'react';
import { useTrackUnavailable } from './useTrackUnavailable';
import { Track } from 'livekit-client';
import { AudioLines, Hand, Mic, MicOff, VideoOff } from 'lucide-react';
import { initials } from './presentation';
import { meetingName } from './meetingChat';

export function ParticipantVideoTile({ trackRef, spotlight = false, mirrorLocalVideo = true, handRaised = false, moderatorMuted = false }: { trackRef: TrackReferenceOrPlaceholder; spotlight?: boolean; mirrorLocalVideo?: boolean; handRaised?: boolean; moderatorMuted?: boolean }) {
  const participant = trackRef.participant;
  const cameraMuted = useIsMuted(trackRef);
  const trackMicrophoneMuted = useIsMuted({ participant, source: Track.Source.Microphone });
  const microphoneMuted = trackMicrophoneMuted || moderatorMuted;
  const isSpeaking = useIsSpeaking(participant);
  const speaking = isSpeaking && !microphoneMuted;
  const mediaTrack = isTrackReference(trackRef) ? trackRef.publication.track?.mediaStreamTrack : undefined;
  const [failedTrack, setFailedTrack] = useState<MediaStreamTrack | undefined>();
  const unavailable = useTrackUnavailable(mediaTrack);
  const keepVideoMounted = !cameraMuted && isTrackReference(trackRef) && Boolean(mediaTrack && mediaTrack.readyState !== 'ended') && failedTrack !== mediaTrack;
  const showVideo = keepVideoMounted && !unavailable;
  const displayName = meetingName(participant.identity, participant.name);

  return <ParticipantTile
    role="group"
    trackRef={trackRef}
    className={`participant-tile ${speaking ? 'is-speaking' : ''} ${showVideo ? 'has-video' : ''} ${spotlight ? 'is-spotlight' : ''}`}
    data-spotlight={spotlight ? 'true' : 'false'}
    aria-label={`${displayName}${participant.isLocal ? ' (Kamu)' : ''}`}
  >
    {keepVideoMounted && isTrackReference(trackRef) && <VideoTrack
      trackRef={trackRef}
      className={`participant-video ${participant.isLocal && mirrorLocalVideo ? 'is-local-video' : ''}`}
      style={{
        transform: participant.isLocal && mirrorLocalVideo ? 'scaleX(-1)' : 'none',
        ...(showVideo ? {} : { opacity: 0, pointerEvents: 'none' }),
      }}
      autoPlay playsInline muted
      aria-label={`Video kamera ${displayName}`}
      onError={() => setFailedTrack(mediaTrack)}
    />}
    {!showVideo && <>
      <span className={`participant-avatar ${participant.isLocal ? 'is-local' : ''}`}>{initials(displayName)}</span>
      <span className="camera-placeholder"><VideoOff size={13} />{cameraMuted ? 'Kamera mati' : 'Video tidak tersedia'}</span>
    </>}
    <div className="participant-tile-footer">
      <span>{displayName}{participant.isLocal && <small> (Kamu)</small>}</span>
      <span role="img" className={microphoneMuted ? 'tile-mic muted' : 'tile-mic'} aria-label={microphoneMuted ? 'Mikrofon mati' : 'Mikrofon aktif'}>
        {microphoneMuted ? <MicOff size={17} /> : speaking ? <AudioLines size={18} /> : <Mic size={17} />}
      </span>
    </div>
    {speaking && <span className="speaker-label"><span />Berbicara</span>}
    {handRaised && (
      <span className="tile-raise-hand" role="img" aria-label="Mengangkat tangan" title="Mengangkat tangan">
        <Hand size={14} />
      </span>
    )}
  </ParticipantTile>;
}
