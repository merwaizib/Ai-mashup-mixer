export interface TrackSettings {
  volume: number;
  pan: number;
  isMuted: boolean;
  isSolo: boolean;
  playbackRate: number;
  highPassFreq: number;
  lowPassFreq: number;
  isLooping: boolean;
  loopStart: number; // in seconds
  loopEnd: number; // in seconds
  isPlaying: boolean;
}

export interface TrackData {
  id: number;
  file: File | null;
  buffer: AudioBuffer | null;
  settings: TrackSettings;
  bpm: number | null;
  currentTime: number;
  separatedTracks?: {
    vocals: AudioBuffer | null;
    instrumental: AudioBuffer | null;
  };
  activeTrackType: 'original' | 'vocals' | 'instrumental';
  isProcessing: boolean;
}

export type AudioNodes = {
  source?: AudioBufferSourceNode;
  gain: GainNode;
  panner: StereoPannerNode;
  lowPass: BiquadFilterNode;
  highPass: BiquadFilterNode;
  crossfadeGain: GainNode;
};