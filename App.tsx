import React, { useState, useRef, useEffect, useCallback } from 'react';
import { TrackData, TrackSettings, AudioNodes } from './types';
import TrackLane from './components/TrackLane';
import MasterControls from './components/MasterControls';
import { renderMix, detectBPM } from './services/audioService';
import { audioBufferToWav } from './services/separationService';
import { generateMashupTitle } from './services/geminiService';
import { SparklesIcon } from './components/Icons';

const App: React.FC = () => {
    // Overlap mechanism: play vocals from one track over instrumental from the other
    // Mix vocals and instrumental into a single buffer and play/export
    const handleOverlap = async (exportMix = false) => {
        const ctx = getAudioContext();
        const vocals = tracks[0].separatedTracks?.vocals;
        const instrumental = tracks[1].separatedTracks?.instrumental;
        if (!vocals || !instrumental) {
            alert('Please separate both tracks first.');
            return;
        }
        // Stop any currently playing audio
        tracks.forEach(track => {
            const nodes = trackNodesRef.current.get(track.id);
            if (nodes?.source) {
                try { nodes.source.stop(0); nodes.source.disconnect(); } catch(e){}
                nodes.source = undefined;
            }
        });
        // Mix buffers
        const length = Math.max(vocals.length, instrumental.length);
        const sampleRate = vocals.sampleRate;
        const numChannels = Math.max(vocals.numberOfChannels, instrumental.numberOfChannels);
        const mixedBuffer = ctx.createBuffer(numChannels, length, sampleRate);
        for (let ch = 0; ch < numChannels; ch++) {
            const vocalsData = vocals.getChannelData(ch < vocals.numberOfChannels ? ch : 0);
            const instrData = instrumental.getChannelData(ch < instrumental.numberOfChannels ? ch : 0);
            const out = mixedBuffer.getChannelData(ch);
            for (let i = 0; i < length; i++) {
                out[i] = (vocalsData[i] || 0) + (instrData[i] || 0);
            }
        }
        if (exportMix) {
            // Export as WAV
            const wav = await audioBufferToWav(mixedBuffer);
            const blob = new Blob([wav], { type: 'audio/wav' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'overlap_mix.wav';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } else {
            // Play the mix
            const source = ctx.createBufferSource();
            source.buffer = mixedBuffer;
            source.connect(ctx.destination);
            source.start();
        }
    };
    const [isRendering, setIsRendering] = useState(false);
    const [crossfader, setCrossfader] = useState(0);
    const [generatedTitle, setGeneratedTitle] = useState('');
    const [isTitleLoading, setIsTitleLoading] = useState(false);
    
    const initialTrackSettings: TrackSettings = {
        volume: 0.8, pan: 0, isMuted: false, isSolo: false,
        playbackRate: 1.0, highPassFreq: 20, lowPassFreq: 20000,
        isLooping: false, loopStart: 0, loopEnd: 0, isPlaying: false,
    };

    const [tracks, setTracks] = useState<[TrackData, TrackData]>([
        { 
            id: 1, 
            file: null, 
            buffer: null, 
            settings: { ...initialTrackSettings }, 
            bpm: null, 
            currentTime: 0,
            separatedTracks: null,
            activeTrackType: 'original',
            isProcessing: false
        },
        { 
            id: 2, 
            file: null, 
            buffer: null, 
            settings: { ...initialTrackSettings }, 
            bpm: null, 
            currentTime: 0,
            separatedTracks: null,
            activeTrackType: 'original',
            isProcessing: false
        },
    ]);

    const audioCtxRef = useRef<AudioContext | null>(null);
    const trackNodesRef = useRef<Map<number, AudioNodes>>(new Map());
    const animationFrameRef = useRef<number | null>(null);
    const lastAnimationTimeRef = useRef<number>(0);
    const tracksRef = useRef(tracks);

    useEffect(() => {
        tracksRef.current = tracks;
    }, [tracks]);

    const isSoloing = tracks.some(t => t.settings.isSolo);
    const isAnyTrackPlaying = tracks.some(t => t.settings.isPlaying);

    const initAudioNode = useCallback((ctx: AudioContext, trackId: number) => {
        const gain = ctx.createGain();
        const panner = ctx.createStereoPanner();
        const lowPass = ctx.createBiquadFilter();
        lowPass.type = 'lowpass';
        const highPass = ctx.createBiquadFilter();
        highPass.type = 'highpass';
        const crossfadeGain = ctx.createGain();

        gain.connect(panner).connect(lowPass).connect(highPass).connect(crossfadeGain).connect(ctx.destination);
        
        trackNodesRef.current.set(trackId, { gain, panner, lowPass, highPass, crossfadeGain });
    }, []);

    const getAudioContext = useCallback(() => {
        if (!audioCtxRef.current) {
            audioCtxRef.current = new (window.AudioContext || (window as any).webkitAudioContext)();
            initAudioNode(audioCtxRef.current, 1);
            initAudioNode(audioCtxRef.current, 2);
        }
        return audioCtxRef.current;
    }, [initAudioNode]);

    const handleTrackUpdate = (trackId: number, updates: Partial<TrackData>) => {
        setTracks(prev => {
            const newTracks = [...prev] as [TrackData, TrackData];
            const trackIndex = newTracks.findIndex(t => t.id === trackId);
            if (trackIndex !== -1) {
                newTracks[trackIndex] = { ...newTracks[trackIndex], ...updates };
            }
            return newTracks;
        });
    };

    const handleFileChange = async (trackId: number, file: File) => {
        const ctx = getAudioContext();
        if (ctx.state === 'suspended') {
            ctx.resume();
        }
        const arrayBuffer = await file.arrayBuffer();
        const decodedBuffer = await ctx.decodeAudioData(arrayBuffer);
        
        setTracks(prev => {
            const newTracks = [...prev] as [TrackData, TrackData];
            const trackIndex = newTracks.findIndex(t => t.id === trackId);
            if (trackIndex !== -1) {
                const newSettings = { ...newTracks[trackIndex].settings, loopEnd: decodedBuffer.duration, loopStart: 0, isPlaying: false };
                newTracks[trackIndex] = { 
                    ...newTracks[trackIndex], 
                    file, 
                    buffer: decodedBuffer, 
                    settings: newSettings, 
                    bpm: null, 
                    currentTime: 0,
                    separatedTracks: null,
                    activeTrackType: 'original',
                    isProcessing: false
                };
            }
            return newTracks;
        });

        const bpm = await detectBPM(decodedBuffer);
        setTracks(prev => {
             const newTracks = [...prev] as [TrackData, TrackData];
            const trackIndex = newTracks.findIndex(t => t.id === trackId);
            if (trackIndex !== -1) {
                newTracks[trackIndex] = { ...newTracks[trackIndex], bpm };
            }
            return newTracks;
        });
    };

    const handleSettingsChange = (trackId: number, newSettings: Partial<TrackSettings>) => {
        setTracks(prev => {
            const newTracks = [...prev] as [TrackData, TrackData];
            const trackIndex = newTracks.findIndex(t => t.id === trackId);
            if (trackIndex !== -1) {
                const wasPlaying = newTracks[trackIndex].settings.isPlaying;
                if(wasPlaying && (newSettings.playbackRate || newSettings.isLooping !== undefined)) {
                    const nodes = trackNodesRef.current.get(trackId);
                    if(nodes?.source) {
                        try { nodes.source.stop(0); nodes.source.disconnect(); } catch(e){}
                        nodes.source = undefined;
                    }
                }
                newTracks[trackIndex] = { ...newTracks[trackIndex], settings: { ...newTracks[trackIndex].settings, ...newSettings }};
            }
            return newTracks;
        });
    };

    const handleResetSettings = (trackId: number) => {
      handleSettingsChange(trackId, {
        volume: initialTrackSettings.volume,
        pan: initialTrackSettings.pan,
        playbackRate: initialTrackSettings.playbackRate,
        highPassFreq: initialTrackSettings.highPassFreq,
        lowPassFreq: initialTrackSettings.lowPassFreq,
      });
    };
    
    const animationLoop = useCallback(() => {
      if (audioCtxRef.current && tracksRef.current.some(t => t.settings.isPlaying)) {
          const now = audioCtxRef.current.currentTime;
          const delta = now - lastAnimationTimeRef.current;
          lastAnimationTimeRef.current = now;

          setTracks(prevTracks => prevTracks.map(track => {
            if (!track.settings.isPlaying || !track.buffer || delta <= 0) {
              return track;
            }

            let newCurrentTime = track.currentTime + (delta * track.settings.playbackRate);

            if (track.settings.isLooping && newCurrentTime >= track.settings.loopEnd) {
              newCurrentTime = track.settings.loopStart + ((newCurrentTime - track.settings.loopStart) % (track.settings.loopEnd - track.settings.loopStart));
            }

            return { ...track, currentTime: Math.min(newCurrentTime, track.buffer.duration) };
          }) as [TrackData, TrackData]);
      }
      animationFrameRef.current = requestAnimationFrame(animationLoop);
    }, []);

    useEffect(() => {
        if (isAnyTrackPlaying) {
            lastAnimationTimeRef.current = getAudioContext().currentTime;
            animationFrameRef.current = requestAnimationFrame(animationLoop);
        } else {
            if (animationFrameRef.current) {
                cancelAnimationFrame(animationFrameRef.current);
                animationFrameRef.current = null;
            }
        }
        return () => {
            if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
        }
    }, [isAnyTrackPlaying, animationLoop, getAudioContext]);


    const handleSeek = (trackId: number, time: number) => {
        const track = tracksRef.current.find(t => t.id === trackId);
        if (track?.settings.isPlaying) {
            const nodes = trackNodesRef.current.get(trackId);
            if (nodes?.source) {
                try { nodes.source.stop(0); nodes.source.disconnect(); } catch (e) {}
                nodes.source = undefined;
            }
        }
        setTracks(prev => prev.map(t =>
            t.id === trackId ? { ...t, currentTime: Math.max(0, time) } : t
        ) as [TrackData, TrackData]);
    };
    
    const handleTrackPlayPause = (trackId: number) => {
        const ctx = getAudioContext();
        if (ctx.state === 'suspended') {
            ctx.resume();
        }
        setTracks(prev => prev.map(t => 
            (t.id === trackId && t.buffer) ? { ...t, settings: {...t.settings, isPlaying: !t.settings.isPlaying} } : t
        ) as [TrackData, TrackData]);
    };

    const handleMasterPlayPause = () => {
        const ctx = getAudioContext();
        if (ctx.state === 'suspended') {
            ctx.resume();
        }
        const newIsPlaying = !isAnyTrackPlaying;
        setTracks(prev => prev.map(t => 
            t.buffer ? { ...t, settings: { ...t.settings, isPlaying: newIsPlaying } } : t
        ) as [TrackData, TrackData]);
    };
    
    const handleSync = (trackToSyncId: number) => {
        const trackToSync = tracks.find(t => t.id === trackToSyncId);
        const masterTrack = tracks.find(t => t.id !== trackToSyncId);

        if (trackToSync?.bpm && masterTrack?.bpm) {
            const newPlaybackRate = masterTrack.bpm / trackToSync.bpm;
            handleSettingsChange(trackToSyncId, { playbackRate: newPlaybackRate });
        } else {
            alert('Both tracks need a detected BPM to sync.');
        }
    };
    
    useEffect(() => {
        const ctx = audioCtxRef.current;
        if (!ctx) return;

        tracks.forEach(track => {
            const nodes = trackNodesRef.current.get(track.id);
            if (!nodes) return;

            const { settings } = track;
            const soloActive = isSoloing && !settings.isSolo;
            const targetGain = settings.isMuted || soloActive ? 0 : settings.volume;
            nodes.gain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.01);
            nodes.panner.pan.setTargetAtTime(settings.pan, ctx.currentTime, 0.01);
            nodes.highPass.frequency.setTargetAtTime(settings.highPassFreq, ctx.currentTime, 0.01);
            nodes.lowPass.frequency.setTargetAtTime(settings.lowPassFreq, ctx.currentTime, 0.01);

            // Select the appropriate buffer based on track type
            const currentBuffer = track.activeTrackType === 'original' ? track.buffer :
                                track.activeTrackType === 'vocals' ? track.separatedTracks?.vocals || track.buffer :
                                track.activeTrackType === 'instrumental' ? track.separatedTracks?.instrumental || track.buffer :
                                track.buffer;

            if (track.id === 1) {
                nodes.crossfadeGain.gain.setTargetAtTime(Math.cos((crossfader + 1) * 0.25 * Math.PI), ctx.currentTime, 0.01);
            } else {
                nodes.crossfadeGain.gain.setTargetAtTime(Math.cos((1 - crossfader) * 0.25 * Math.PI), ctx.currentTime, 0.01);
            }

            // --- Audio Playback Logic ---
            if (!track.buffer) return;

            const isAudioPlaying = !!nodes.source;
            const shouldBePlaying = settings.isPlaying && !soloActive;

            if (shouldBePlaying && !isAudioPlaying) {
                const source = ctx.createBufferSource();
                source.buffer = track.buffer;
                source.playbackRate.value = settings.playbackRate;
                
                if (settings.isLooping && settings.loopEnd > settings.loopStart) {
                    source.loop = true;
                    source.loopStart = settings.loopStart;
                    source.loopEnd = settings.loopEnd;
                }
                source.connect(nodes.gain);

                let offset = track.currentTime;
                if(source.loop && (offset >= source.loopEnd || offset < source.loopStart)) {
                    offset = source.loopStart;
                }
                source.start(0, offset);
                nodes.source = source;
            } else if (!shouldBePlaying && isAudioPlaying) {
                try { nodes.source.stop(0); nodes.source.disconnect(); } catch(e) {}
                nodes.source = undefined;
            }
        });
    }, [tracks, isSoloing, crossfader, getAudioContext]);

    const handleExport = async () => {
        if (!tracks[0].buffer || !tracks[1].buffer) {
            alert('Please load both tracks before exporting.');
            return;
        }
        setIsRendering(true);
        try {
            const wavBlob = await renderMix(tracks[0], tracks[1], crossfader);
            const url = URL.createObjectURL(wavBlob);
            const a = document.createElement('a');
            a.href = url;
            const filename = generatedTitle ? `${generatedTitle.replace(/ /g, '_')}.wav` : 'mashup_mix.wav';
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } catch (error) {
            console.error('Export failed:', error);
            alert('An error occurred during export.');
        } finally {
            setIsRendering(false);
        }
    };

    const handleGenerateTitle = async () => {
        if (!tracks[0].file || !tracks[1].file) return;
        setIsTitleLoading(true);
        setGeneratedTitle('');
        const title = await generateMashupTitle(tracks[0].file.name, tracks[1].file.name);
        setGeneratedTitle(title);
        setIsTitleLoading(false);
    }
    
    const canExport = tracks[0].buffer !== null && tracks[1].buffer !== null;
    const canGenerateTitle = process.env.API_KEY ? canExport : false;

    return (
        <div className="min-h-screen bg-gray-900 text-gray-200 font-sans p-4 sm:p-6 lg:p-8">
            <div className="max-w-7xl mx-auto">
                <header className="flex justify-between items-center mb-6 pb-4 border-b border-gray-700">
                    <div className="flex items-center space-x-3">
                        <SparklesIcon className="w-8 h-8 text-indigo-400" />
                        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">AI Mashup Mixer</h1>
                    </div>
                </header>

                <main>
                    <div className="space-y-4">
                        {tracks.map((track) => (
                            <TrackLane 
                                key={track.id}
                                trackData={track} 
                                tracksData={tracks}
                                isSoloing={isSoloing} 
                                onFileChange={handleFileChange} 
                                onSettingsChange={handleSettingsChange} 
                                onResetSettings={handleResetSettings}
                                onSeek={handleSeek}
                                onSync={handleSync}
                                onPlayPause={handleTrackPlayPause}
                                onTrackUpdate={handleTrackUpdate}
                            />
                        ))}
                        <div className="mt-6 flex flex-col items-center gap-2">
                            <button
                                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 rounded-lg text-white font-bold disabled:opacity-50"
                                onClick={() => handleOverlap(false)}
                                disabled={!(tracks[0].separatedTracks?.vocals && tracks[1].separatedTracks?.instrumental)}
                            >
                                Play Overlap Vocals (Track 1) + Instrumental (Track 2)
                            </button>
                            <button
                                className="px-4 py-2 bg-green-600 hover:bg-green-500 rounded-lg text-white font-bold disabled:opacity-50"
                                onClick={() => handleOverlap(true)}
                                disabled={!(tracks[0].separatedTracks?.vocals && tracks[1].separatedTracks?.instrumental)}
                            >
                                Export Overlap Mix (WAV)
                            </button>
                        </div>
                    </div>
                    
                    <MasterControls 
                        isPlaying={isAnyTrackPlaying}
                        isRendering={isRendering}
                        onPlayPause={handleMasterPlayPause}
                        crossfaderValue={crossfader}
                        onCrossfaderChange={setCrossfader}
                        onExport={handleExport}
                        onGenerateTitle={handleGenerateTitle}
                        canExport={canExport}
                        canGenerateTitle={canGenerateTitle}
                    />
                    {(isTitleLoading || generatedTitle) && (
                        <div className="mt-4 p-4 bg-gray-800 rounded-lg text-center">
                            <h3 className="text-lg font-semibold text-purple-400">AI Generated Title</h3>
                            {isTitleLoading ? (
                                <div className="animate-pulse text-gray-400">Generating...</div>
                            ) : (
                                <p className="text-2xl font-bold mt-1">{generatedTitle}</p>
                            )}
                        </div>
                    )}
                </main>
                <footer className="text-center mt-8 text-gray-500 text-xs">
                    <p>Designed by a Senior Frontend Engineer. For best experience, use Chrome or Firefox.</p>
                    <p>Audio processing and BPM detection are done locally in your browser.</p>
                </footer>
            </div>
        </div>
    );
};

export default App;
