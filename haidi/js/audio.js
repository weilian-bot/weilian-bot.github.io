/*
 * 程序化音效模块（微信小游戏 / 浏览器通用，UMD）
 *
 * 全部用 WebAudio 振荡器 + 噪声实时合成，不引用任何音频文件：
 *   - 零素材、零体积，主包不会因为音效变大
 *   - 关键是零版权风险，不会像美术素材那样被审核判「侵犯著作权」
 *   - 参数集中在 VOICES 表里，改一个数就是另一种手感
 *
 * 微信小游戏用 wx.createWebAudioContext()，浏览器用 AudioContext。
 * 取不到就静默降级，游戏照跑，不会报错。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DEEPSA_SFX = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 每种音效的配比：起始频率 → 结束频率、时长、音量、波形
   *
   * 这一版按「深海」重调过：
   *   1. 主开火从 920Hz 三角波降到 640Hz，单发音量 0.20→0.13 —— 它每 0.095 秒响一次，
   *      原来听 30 秒耳朵就累了；降下来以后密集连射是「哒哒」的水声而不是针刺
   *   2. 命中从 1500Hz 方波换成 820Hz 正弦，刺耳度掉一大截，靠频率差保留反馈
   *   3. 受伤从方波换锯齿并拉长衰减，像闷响而不是电击
   *   4. 噪声统一过 900Hz 低通，整体更「水下」
   */
  var VOICES = {
    fire: { f0: 640, f1: 330, dur: 0.055, vol: 0.13, type: 'triangle', noise: 0.07 },
    fireCharged: { f0: 250, f1: 105, dur: 0.15, vol: 0.34, type: 'sawtooth', noise: 0.16 },
    hit: { f0: 820, f1: 560, dur: 0.028, vol: 0.07, type: 'sine', noise: 0.0 },
    kill: { f0: 300, f1: 110, dur: 0.20, vol: 0.26, type: 'sine', noise: 0.16 },
    killBig: { f0: 190, f1: 62, dur: 0.36, vol: 0.40, type: 'sawtooth', noise: 0.30 },
    hurt: { f0: 130, f1: 56, dur: 0.28, vol: 0.42, type: 'sawtooth', noise: 0.34 },
    empty: { f0: 200, f1: 170, dur: 0.05, vol: 0.11, type: 'square', noise: 0.0 },
    boss: { f0: 80, f1: 44, dur: 1.0, vol: 0.50, type: 'sawtooth', noise: 0.26 },
    wave: { f0: 540, f1: 780, dur: 0.18, vol: 0.18, type: 'triangle', noise: 0.0 },
    power: { f0: 360, f1: 980, dur: 0.20, vol: 0.17, type: 'triangle', noise: 0.05 }
  };

  function createAudio(opts) {
    opts = opts || {};
    var ctx = null;
    var master = null;
    var noiseBuf = null;
    var ready = false;
    var unlocked = false;

    function getCtor() {
      if (typeof wx !== 'undefined' && typeof wx.createWebAudioContext === 'function') {
        return function () { return wx.createWebAudioContext(); };
      }
      if (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
        var AC = window.AudioContext || window.webkitAudioContext;
        return function () { return new AC(); };
      }
      return null;
    }

    function init() {
      if (ready) return true;
      var mk = getCtor();
      if (!mk) return false;
      try {
        ctx = mk();
        master = ctx.createGain();
        master.gain.value = opts.volume != null ? opts.volume : 0.58;
        master.connect(ctx.destination);

        // 噪声缓冲复用一次，后面所有噪声都从它取样
        var len = Math.floor(ctx.sampleRate * 0.5);
        noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        var data = noiseBuf.getChannelData(0);
        for (var i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * 0.7;
        ready = true;
        return true;
      } catch (e) {
        ready = false;
        return false;
      }
    }

    // iOS / 微信需要用户交互后才能出声，第一次触摸时调一次
    function unlock() {
      if (!init()) return;
      if (unlocked) return;
      try {
        if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
        unlocked = true;
      } catch (e) { /* 忽略 */ }
    }

    function tone(f0, f1, dur, vol, type, delay) {
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      var t = ctx.currentTime + (delay || 0);
      o.type = type || 'sine';
      o.frequency.setValueAtTime(f0, t);
      if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + Math.min(0.02, dur / 3));
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g);
      g.connect(master);
      o.start(t);
      o.stop(t + dur + 0.02);
    }

    function noise(dur, vol, delay) {
      if (!noiseBuf) return;
      var s = ctx.createBufferSource();
      s.buffer = noiseBuf;
      var g = ctx.createGain();
      var t = ctx.currentTime + (delay || 0);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      // 低通过滤，避免噪声太尖；900Hz 让它更像水里的闷响而不是电气火花
      var f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 900;
      s.connect(f); f.connect(g); g.connect(master);
      s.start(t);
      s.stop(t + dur + 0.02);
    }

    function play(name, gain) {
      if (!ready && !init()) return;
      var v = VOICES[name];
      if (!v) return;
      var k = gain == null ? 1 : gain;
      try {
        tone(v.f0, v.f1, v.dur, v.vol * k, v.type);
        if (v.noise > 0) noise(v.dur * 0.9, v.noise * k * 0.5);
      } catch (e) { /* 忽略，音效失败不影响游戏 */ }
    }

    function setVolume(v) {
      if (master) { try { master.gain.value = v; } catch (e) { } }
    }

    return {
      unlock: unlock,
      play: play,
      setVolume: setVolume,
      isReady: function () { return ready; }
    };
  }

  return { createAudio: createAudio, VOICES: VOICES };
});
