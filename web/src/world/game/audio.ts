// All sound is synthesized with WebAudio — no audio files. Starts on the first user gesture.
type Sfx = "coin" | "paper" | "stamp" | "discover" | "pop" | "click" | "alert" | "step" | "idea" | "success" | "refund";

class GameAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private musicGain!: GainNode;
  private sfxGain!: GainNode;
  private musicTimer: ReturnType<typeof setInterval> | null = null;
  private beat = 0;
  sfxOn = localStorage.getItem("al.sfx") !== "0";
  musicOn = localStorage.getItem("al.music") !== "0";
  private lastStep = 0;

  /** Call from a click / key handler. */
  start() {
    if (this.ctx) { this.ctx.resume(); return; }
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.master = this.ctx.createGain(); this.master.gain.value = 0.9; this.master.connect(this.ctx.destination);
    this.sfxGain = this.ctx.createGain(); this.sfxGain.gain.value = this.sfxOn ? 0.5 : 0; this.sfxGain.connect(this.master);
    this.musicGain = this.ctx.createGain(); this.musicGain.gain.value = this.musicOn ? 0.16 : 0; this.musicGain.connect(this.master);
    this.musicTimer = setInterval(() => this.musicStep(), 430);
  }
  setSfx(on: boolean) { this.sfxOn = on; localStorage.setItem("al.sfx", on ? "1" : "0"); if (this.ctx) this.sfxGain.gain.value = on ? 0.5 : 0; }
  setMusic(on: boolean) { this.musicOn = on; localStorage.setItem("al.music", on ? "1" : "0"); if (this.ctx) this.musicGain.gain.setTargetAtTime(on ? 0.16 : 0, this.ctx.currentTime, 0.3); }
  stop() { if (this.musicTimer) clearInterval(this.musicTimer); this.musicTimer = null; this.ctx?.close(); this.ctx = null; }

  private tone(freq: number, dur: number, opts: { type?: OscillatorType; gain?: number; at?: number; to?: number; dest?: AudioNode } = {}) {
    const ctx = this.ctx!; const t = ctx.currentTime + (opts.at ?? 0);
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.type = opts.type ?? "sine"; o.frequency.setValueAtTime(freq, t);
    if (opts.to) o.frequency.exponentialRampToValueAtTime(opts.to, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(opts.gain ?? 0.5, t + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(opts.dest ?? this.sfxGain); o.start(t); o.stop(t + dur + 0.05);
  }
  private noise(dur: number, freq: number, gain = 0.4, at = 0, q = 1) {
    const ctx = this.ctx!; const t = ctx.currentTime + at;
    const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * dur), ctx.sampleRate);
    const d = buf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource(); src.buffer = buf;
    const f = ctx.createBiquadFilter(); f.type = "bandpass"; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(this.sfxGain); src.start(t);
  }

  play(name: Sfx) {
    if (!this.ctx || !this.sfxOn) return;
    switch (name) {
      case "coin": this.tone(1320, 0.09, { gain: 0.35 }); this.tone(1980, 0.22, { gain: 0.3, at: 0.07 }); break;
      case "refund": this.tone(1480, 0.1, { gain: 0.3 }); this.tone(990, 0.2, { gain: 0.28, at: 0.08 }); break;
      case "paper": this.noise(0.16, 3200, 0.35, 0, 0.8); this.noise(0.1, 5200, 0.2, 0.09, 1.2); break;
      case "stamp": this.tone(150, 0.28, { type: "triangle", gain: 0.9, to: 48 }); this.noise(0.22, 420, 0.7, 0, 0.6); break;
      case "discover": [659, 784, 988, 1319].forEach((f, i) => this.tone(f, 0.26, { type: "triangle", gain: 0.3, at: i * 0.08 })); break;
      case "idea": this.tone(880, 0.12, { type: "triangle", gain: 0.3 }); this.tone(1175, 0.3, { type: "triangle", gain: 0.3, at: 0.1 }); break;
      case "success": [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 0.3, { type: "triangle", gain: 0.3, at: i * 0.07 })); break;
      case "pop": this.tone(420, 0.1, { gain: 0.35, to: 760 }); break;
      case "click": this.tone(720, 0.045, { type: "square", gain: 0.12 }); break;
      case "alert": this.tone(330, 0.16, { type: "sawtooth", gain: 0.22 }); this.tone(262, 0.26, { type: "sawtooth", gain: 0.22, at: 0.15 }); break;
      case "step": {
        const now = performance.now(); if (now - this.lastStep < 170) return; this.lastStep = now;
        this.noise(0.05, 900 + Math.random() * 300, 0.12, 0, 1.5); break;
      }
    }
  }

  // A slow pentatonic music box over a soft pad — generative, never loops exactly.
  private musicStep() {
    if (!this.ctx || !this.musicOn || this.ctx.state !== "running") return;
    const scale = [392, 440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5];
    const roots = [196, 220, 261.63, 174.61];
    const b = this.beat++;
    if (b % 16 === 0) {
      const root = roots[Math.floor(b / 16) % roots.length];
      for (const m of [1, 1.5, 2]) this.tone(root * m, 6.5, { type: "sine", gain: 0.14, dest: this.musicGain });
    }
    if (Math.random() < (b % 4 === 0 ? 0.85 : 0.38)) {
      const f = scale[Math.floor(Math.random() * scale.length)];
      this.tone(f, 1.6, { type: "triangle", gain: 0.2, dest: this.musicGain });
      if (Math.random() < 0.25) this.tone(f * 2, 1.2, { type: "sine", gain: 0.07, at: 0.21, dest: this.musicGain });
    }
  }
}

export const audio = new GameAudio();
