/*
 * 海底无双大猎杀 —— 核心玩法模块
 * 微信小游戏 / 浏览器通用（UMD）
 *
 * 设计要点：
 *   1. 光 = 子弹 = 生命。开火消耗光能，击杀敌人吸回光能。
 *   2. 不开火蓄能：静默 1 秒后回复加速，下一发伤害更高。鼓励「点射挑目标」。
 *   3. 全程对象池，不 new 对象，保证一屏几百弹时不掉帧。
 *   4. 所有绘制走程序化 + 预渲染发光贴图，不依赖任何外部图片资源。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DEEPSEA = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var W = 1080;              // 设计坐标宽（固定）
  var TAU = Math.PI * 2;

  /* ------------------------------------------------------------------ *
   * 工具
   * ------------------------------------------------------------------ */
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function randInt(a, b) {
    if (!(b >= a)) return a;                    // 区间无效时退到下限，绝不返回越界下标
    return Math.floor(a + Math.random() * (b - a + 1));
  }
  function dist2(ax, ay, bx, by) { var dx = ax - bx, dy = ay - by; return dx * dx + dy * dy; }

  /* ------------------------------------------------------------------ *
   * 可增长对象池：acquire / release，active 用交换删除，避免每帧 splice
   * ------------------------------------------------------------------ */
  function Pool(factory) {
    this.factory = factory;
    this.free = [];
    this.active = [];
  }
  Pool.prototype.acquire = function () {
    var o = this.free.pop() || this.factory();
    o._active = true;
    this.active.push(o);
    return o;
  };
  Pool.prototype.release = function (o) {
    if (!o._active) return;
    o._active = false;
    var a = this.active;
    var i = a.indexOf(o);
    if (i >= 0) { a[i] = a[a.length - 1]; a.pop(); }
    this.free.push(o);
  };
  Pool.prototype.releaseAll = function () {
    var a = this.active;
    while (a.length) { var o = a.pop(); o._active = false; this.free.push(o); }
  };
  Pool.prototype.count = function () { return this.active.length; };

  /* ------------------------------------------------------------------ *
   * 可调参数
   * ------------------------------------------------------------------ */
  var CFG = {
    playerR: 30,                 // 子弹判定的机体半径
    playerBodyR: 18,             // 撞机体判定的核心（小判定、可擦弹）
    playerSpeedLerp: 9,          // 越小越「有重量」：拖多远都按自己的加速度追过来
    playerMaxSpd: 1450,          // 世界单位/秒 的航速上限（视野宽约 2200，横穿一屏约 1.9 秒）
    playerTurnRate: 8.5,         // 舰体转向角速度（弧度/秒），约 490°/s
    playerOffsetY: 0,            // 割草肉鸽：跟手指 1:1 走，整屏都能到（原来 110 偏移导致屏幕底部 110px 够不到）

    // 自动开火：玩家只管走位和选卡，不靠手速
    fireInterval: 0.095,         // 基础射击间隔
    bulletSpeed: 2500,
    bulletDmg: 1.2,

    // 过载：击杀攒能量，满槽爆一次（割草爽点）
    energyMax: 100,
    energyStart: 0,
    overloadTime: 2.4,           // 过载持续秒数
    overloadFireMul: 0.42,       // 过载时射击间隔倍率（越小越快）
    overloadDmgMul: 1.7,
    overloadR: 1.5,

    lives: 5,
    invuln: 2.0,                 // 受击后无敌时间
    stageDiff: 1.15,             // 整体关卡难度：全关卡怪血量 ×1.15（含无尽/副本/Boss）

    waveTime: 18,                // 单波时长。照《向僵尸开炮》的 5 波一关算：5×18 秒 + 中途选卡 ≈ 2 分钟一局
    bossEvery: 3,                // 每 3 波一个 Boss
    enemyCap: 140,               // 同屏小怪上限（横屏视野拉开约 1.4 倍面积，上限同步上调，保持「割草」密度）
                                 // 压太低就没了割草感：屏幕上真正能看到的往往只有十几只，剩下全在屏幕外排队

    maxParticles: 360,
    maxOrbs: 80,                 // 击杀掉的光尘上限
    maxPops: 56,                 // 同屏伤害飘字上限：横屏同屏命中更多，别让数字被挤掉
    grazeBonus: 6,               // 擦弹一次加多少分
    grazeR: 34                   // 擦弹判定：命中圈外多出这一圈就算擦过
  };

  /* ------------------------------------------------------------------ *
   * 局内流派表：每个流派 3 级，第三级是形态质变（不是数值 +1）
   * ------------------------------------------------------------------ */
  // 流派等级上限：原来 3 级就封顶，3 级之后只剩「通用强化」在刷，卡池会干。
  // 现在拉到 5 级：4 级是「这条线继续长」，5 级是「终极形态」，一局里同一条线能吃到两次质变
  var MAX_LV = 5;
  /* ------------------------------------------------------------------ *
   * 八大流派（2026-12 重做）
   * 参考的是肉鸽割草这一类的通用设计语言：护身类（环绕/圣经）、轰击类（陨火/
   * 圣水）、开路类（散射/鞭子）、控制类（霜咒）、连锁类（雷环）。选八条、砍掉
   * 其余四条，是为了「每一条都长得不一样」——十二条同时存在时，屏幕上什么都看不清，
   * 玩家选完也记不住自己拿了什么。每条一个颜色、一个字、一个专属演出。
   * ------------------------------------------------------------------ */
  var SKILL_POOL = ['shard', 'arc', 'frost', 'seek', 'flame', 'laser', 'orbit', 'gravity'];
  var SKILL_STYLE = {
    shard: { short: '裂浪', col: '137,246,255', kind: 'spread' },
    arc: { short: '雷链', col: '168,190,255', kind: 'bolt' },
    frost: { short: '霜咒', col: '150,225,255', kind: 'snow' },
    seek: { short: '追猎', col: '255,182,110', kind: 'missile' },
    flame: { short: '陨火', col: '255,140,70', kind: 'fire' },
    laser: { short: '湮灭', col: '196,132,255', kind: 'beam' },
    orbit: { short: '刃环', col: '120,255,220', kind: 'orbit' },
    gravity: { short: '黑洞', col: '160,132,255', kind: 'hole' }
  };
  function skillStyle(id) { return SKILL_STYLE[id] || null; }

  var UPGRADES = [
    {
      id: 'shard', name: '裂浪', tag: '开路',
      levels: ['双发点射 → 三发，弹幕开始有形状', '四发扇形，正面掀开一条路', '五发宽扇 · 质变：整个正面被弹潮洗一遍', '六发 · 每发更粗更亮', '七发环射 · 终极：三百六十度弹幕环']
    },
    {
      id: 'arc', name: '雷链', tag: '连锁',
      levels: ['命中迸出电弧，跳向最近 1 个敌人', '跳 2 个，每跳继承 45% 伤害', '跳 3 个 · 质变：落雷从天而降', '跳 4 个，链不再递减', '跳 6 个 · 终极：全场挂在同一条雷链上']
    },
    {
      id: 'frost', name: '霜咒', tag: '控制',
      levels: ['命中减速 30%，持续 1.5 秒', '减速 45%，持续 2 秒', '减速 55% · 质变：命中炸开一圈冰环', '减速 70%，持续 3 秒', '命中即冻结 · 终极：冰晶当场爆开']
    },
    {
      id: 'seek', name: '追猎', tag: '导弹',
      levels: ['子弹自动偏转追最近敌人', '转向更快，可追侧向目标', '全部锁定同一目标集火 · 质变', '先期锁定，屏幕外也算', '拐弯追第二个目标 · 终极']
    },
    {
      id: 'burst', name: '光爆', tag: '范围',
      levels: ['击杀产生 60 范围小爆炸', '爆炸 95 范围，伤害 +50%', '爆炸 140 范围并连锁引爆 · 质变', '爆炸 180 范围，连锁两层', '爆炸 240 范围，一发清一片 · 终极形态']
    },
    /* ---- 以下五项是照着《向僵尸开炮》的技能路线补齐的 ---- */
    {
      id: 'flame', name: '陨火', tag: '轰击',
      levels: ['命中即点燃，一路持续灼烧', '陨石从头顶砸下来 · 落点起火', '燃尽炸开 · 火往旁边传', '整片海烧成一圈火墙', '连锁三层 · 终极：火海铺满视野']
    },
    {
      id: 'venom', name: '腐蚀', tag: '持续',
      levels: ['命中上毒，持续腐蚀，可层层叠加', '叠得更久，毒更狠', '被毒死的敌人向四周喷一圈毒 · 质变', '叠到极深，毒入骨里', '毒死连锁传染全场 · 终极形态']
    },
    {
      id: 'laser', name: '湮灭', tag: '贯穿',
      levels: ['每 1.6 秒打出一条贯穿光束', '每 1.2 秒，光束更宽更沉', '每 0.9 秒 · 质变：沿途二次爆闪', '每 0.7 秒，同时打两条', '每 0.5 秒，三向扫射 · 终极']
    },
    {
      id: 'orbit', name: '刃环', tag: '护身',
      levels: ['2 片光刃绕机体转，碰到就掉血', '4 片，转速加快', '6 片 · 质变：碰到敌弹直接削掉', '8 片，刃更长', '10 片 · 终极：一圈完整的护盾环']
    },
    {
      id: 'gravity', name: '黑洞', tag: '聚怪',
      levels: ['机体周围形成引力场，把敌人往里拽', '引力加强，附带轻微减速', '场心压满 · 质变：直接引爆', '吞噬范围更大，引爆更频繁', '坍缩 · 终极：整屏吸附']
    },
    /* ---- 两个原创机制：把「躲」这件事本身变成资源 ---- */
    {
      id: 'devour', name: '吞噬', tag: '机制',
      levels: ['靠近 90 以内的敌弹被直接吞掉，每颗 +2 能量', '范围 130，每颗 +3 能量', '范围 180，每颗 +4 能量，吞弹炸一圈光 · 质变', '范围 230，每颗 +5 能量', '范围 300，吞弹反打一圈 · 终极形态']
    },
    {
      id: 'stasis', name: '迟滞', tag: '机制',
      levels: ['每 10 秒全场慢下来 0.6 秒（敌弹也慢）', '每 7 秒，持续 0.9 秒', '每 5 秒，1.2 秒，且减速期间伤害 +50% · 质变', '每 3.5 秒，1.5 秒', '每 2.5 秒，常年半慢 · 终极形态']
    }
  ];

  /* ------------------------------------------------------------------ *
   * 预渲染发光贴图（一次生成，之后只 drawImage，避免每帧建渐变）
   * ------------------------------------------------------------------ */
  function makeGlowSprite(createCanvas, r, g, b, power) {
    var S = 128;
    var cv = createCanvas();
    cv.width = S; cv.height = S;
    var c = cv.getContext('2d');
    var grad = c.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grad.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',1)');
    grad.addColorStop(0.25, 'rgba(' + r + ',' + g + ',' + b + ',' + (0.55 * power) + ')');
    grad.addColorStop(0.6, 'rgba(' + r + ',' + g + ',' + b + ',' + (0.16 * power) + ')');
    grad.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0)');
    c.fillStyle = grad;
    c.fillRect(0, 0, S, S);
    return cv;
  }

  /* ------------------------------------------------------------------ *
   * 预渲染光柱贴图：横向两边透明、纵向自上而下淡出，避免硬直线边缘
   * ------------------------------------------------------------------ */
  function makeBeamSprite(createCanvas, r, g, b) {
    var BW = 420, BH = 1024;
    var cv = createCanvas();
    cv.width = BW; cv.height = BH;
    var c = cv.getContext('2d');

    // 1. 横向渐变（中间亮、两边透明）
    var gh = c.createLinearGradient(0, 0, BW, 0);
    gh.addColorStop(0, 'rgba(' + r + ',' + g + ',' + b + ',0)');
    gh.addColorStop(0.28, 'rgba(' + r + ',' + g + ',' + b + ',0.55)');
    gh.addColorStop(0.5, 'rgba(' + r + ',' + g + ',' + b + ',1)');
    gh.addColorStop(0.72, 'rgba(' + r + ',' + g + ',' + b + ',0.55)');
    gh.addColorStop(1, 'rgba(' + r + ',' + g + ',' + b + ',0)');
    c.fillStyle = gh;
    c.fillRect(0, 0, BW, BH);

    // 2. 用 destination-in 叠一个纵向 alpha，越往下越淡
    var gv = c.createLinearGradient(0, 0, 0, BH);
    gv.addColorStop(0, 'rgba(255,255,255,1)');
    gv.addColorStop(0.35, 'rgba(255,255,255,0.55)');
    gv.addColorStop(0.75, 'rgba(255,255,255,0.12)');
    gv.addColorStop(1, 'rgba(255,255,255,0)');
    c.globalCompositeOperation = 'destination-in';
    c.fillStyle = gv;
    c.fillRect(0, 0, BW, BH);
    c.globalCompositeOperation = 'source-over';
    return cv;
  }

  /* ------------------------------------------------------------------ *
   * 主体
   * ------------------------------------------------------------------ */
  function createGame(opts) {
    opts = opts || {};
    var canvas = opts.canvas;
    var ctx = canvas.getContext('2d');
    var createCanvas = opts.createCanvas || function () {
      var c = document.createElement('canvas');
      return c;
    };
    var storage = opts.storage || { get: function () { return ''; }, set: function () { } };
    var onStateChange = opts.onStateChange || function () { };
    var audio = opts.audio || null;

    // 音效统一入口，取不到音频时静默降级，不影响玩法
    function sfx(name, gain) {
      if (!audio) return;
      try { audio.play(name, gain); } catch (e) { /* 忽略 */ }
    }

    var hitStop = 0;          // 命中顿帧（秒），>0 时冻结世界更新
    var lastEmpty = -9;       // 「光不够」空击音的节流

    var H = opts.height || 1920;   // 设计高度（按屏幕比例由入口换算）
    // 横屏战斗视野缩放：屏幕只有 ~600 高，若还按竖屏 1:1 画，机体/怪/飘字/弹幕会大 3 倍。
    // 战斗世界坐标放大 1/BZ 倍、渲染时整体缩小 BZ 投影回屏幕：所有实体相对比例不变，只是视野拉开
    var BZ = Math.max(0.40, Math.min(0.52, H / 1250));
    /* ---------------- 大地图 + 相机 ----------------
     * 视野 = 屏幕 / BZ（世界单位）；地图 = 视野 × MAPK，比一屏大出去一大截。
     * 相机以主角为中心（带平滑），夹在地图边界内；屏幕外的东西一律不画。
     * camX / camY 是相机左上角的世界坐标，render 时整体 translate(-camX, -camY)。 */
    var MAPK = 3.0;                       // 地图相对视野的倍数（3×3 = 9 屏面积）
    var SCRW = W, SCRH = H;               // 屏幕设计坐标尺寸（resize 时同步）
    var camX = 0, camY = 0;               // 相机左上角（世界坐标）
    function viewW() { return SCRW / BZ; }
    function viewH() { return SCRH / BZ; }
    function worldW() { return viewW() * MAPK; }
    function worldH() { return viewH() * MAPK; }
    var ART_ROOT = opts.artRoot || 'art/';   // 素材目录：H5 用 art/，微信包用压缩过的 art_wx/
    var offsetY = opts.offsetY || 0;   // 顶部安全区（设计坐标）：微信胶囊下方开始画
    var scale = 1;                 // canvas.width / W

    var glowCyan = makeGlowSprite(createCanvas, 90, 255, 220, 1.0);
    var glowOrange = makeGlowSprite(createCanvas, 255, 165, 80, 1.0);
    var glowWhite = makeGlowSprite(createCanvas, 235, 255, 250, 0.9);
    var glowGreen = makeGlowSprite(createCanvas, 150, 255, 190, 0.85);
    // 腐蚀专用：偏黄绿的毒光。用 glowGreen 那套薄荷绿，毒看起来像治疗
    var glowToxic = makeGlowSprite(createCanvas, 170, 240, 90, 0.92);
    // 流派专属发光：这三个是「玩家必须一眼认出」的颜色，不能借用青绿海水的底色
    var glowFrost = makeGlowSprite(createCanvas, 130, 205, 255, 0.98);   // 低温：冷蓝
    var glowVoid = makeGlowSprite(createCanvas, 160, 110, 255, 0.95);    // 引力：紫蓝
    var glowEmber = makeGlowSprite(createCanvas, 255, 120, 45, 0.98);    // 灼烧：橙红
    var glowPink = makeGlowSprite(createCanvas, 255, 95, 175, 0.95);     // 敌弹：洋红
    var glowPurple = makeGlowSprite(createCanvas, 175, 155, 255, 0.95);
    var beamSprite = makeBeamSprite(createCanvas, 110, 240, 215);

    /* ---------------- 战斗背景（位图素材） ----------------
     * 背景用画好的整图，不再用多边形拼。三张按关卡轮换：
     * 1-8 深海峡谷、9-15 沉船残骸、16 以后热泉秘境。
     * 图没加载好（node 测试环境没有 Image）时自动退回原来的渐变背景。 */
    var BG_ART = [
      { src: ART_ROOT + 'bg_canyon.jpg', el: null, ok: false, started: false, grade: 0.14, gradeCol: '3,14,28' },
      { src: ART_ROOT + 'bg_rift.jpg',   el: null, ok: false, started: false, grade: 0.13, gradeCol: '6,10,26' },
      { src: ART_ROOT + 'bg_wreck.jpg',  el: null, ok: false, started: false, grade: 0.17, gradeCol: '4,16,26' },
      { src: ART_ROOT + 'bg_reef.jpg',   el: null, ok: false, started: false, grade: 0.14, gradeCol: '3,18,22' },
      { src: ART_ROOT + 'bg_vent.jpg',   el: null, ok: false, started: false, grade: 0.12, gradeCol: '10,10,20' }
    ];
    function makeImageEl() {
      if (opts.createImage) {
        try { return opts.createImage(); } catch (eI) { return null; }
      }
      if (typeof wx !== 'undefined' && wx && wx.createImage) {
        try { return wx.createImage(); } catch (eW) { return null; }
      }
      if (typeof Image !== 'undefined') {
        try { return new Image(); } catch (eB) { return null; }
      }
      return null;
    }
    // 按需加载：一张 1080×1920 解码后约 8MB 内存，三张同时常驻对低端机不友好
    function ensureArt(b) {
      if (!b || b.started) return;
      b.started = true;
      var im = makeImageEl();
      if (!im) return;
      b.el = im;
      im.onload = function () { b.ok = true; };
      im.onerror = function () { b.ok = false; };
      im.src = b.src;
    }
    function bgArt() {
      // 五张按关卡分段：1-5 峡谷 / 6-8 裂谷 / 9-13 沉船 / 14-17 珊瑚礁 / 18 以后热泉
      var a;
      if (mode === 'endless') a = BG_ART[1];
      else if (stage >= 18) a = BG_ART[4];
      else if (stage >= 14) a = BG_ART[3];
      else if (stage >= 9) a = BG_ART[2];
      else if (stage >= 6) a = BG_ART[1];
      else a = BG_ART[0];
      ensureArt(a);
      return a;
    }
    // 五张按关卡分段（原来 3 张，现在 5 张：多了裂谷和珊瑚礁）
    // 首次进战斗前就把三张都热起来：切关时不会先闪一帧渐变背景
    for (var bgi = 0; bgi < BG_ART.length; bgi++) ensureArt(BG_ART[bgi]);

    /* ---------------- 机体立绘（位图素材） ----------------
     * 五艘船各一张俯视位图，都是机头朝上。画不出来时退回原来的代码机体。
     * 尾焰/呼吸光/诱饵灯亮度这些「玩法反馈」仍然由代码叠在图上，不能只靠图。 */
    var SHIP_ART = [
      { src: ART_ROOT + 'ship_deep.png',  el: null, ok: false, started: false, h: 196, flame: 'rgba(120,255,230,0.40)', fn: 2, fl: 62, fs: 34, fw: 4,   gc: 'cyan' },
      { src: ART_ROOT + 'ship_hunt.png',  el: null, ok: false, started: false, h: 210, flame: 'rgba(255,172,92,0.45)',  fn: 2, fl: 58, fs: 46, fw: 4.5, gc: 'orange' },
      { src: ART_ROOT + 'ship_lamp.png',  el: null, ok: false, started: false, h: 190, flame: 'rgba(150,255,210,0.34)', fn: 2, fl: 48, fs: 26, fw: 3.4, lure: true, gc: 'green' },
      { src: ART_ROOT + 'ship_maw.png',   el: null, ok: false, started: false, h: 214, flame: 'rgba(255,140,70,0.48)',  fn: 3, fl: 66, fs: 44, fw: 5,   gc: 'ember' },
      { src: ART_ROOT + 'ship_abyss.png', el: null, ok: false, started: false, h: 224, flame: 'rgba(170,200,255,0.30)', fn: 3, fl: 46, fs: 30, fw: 3,   gc: 'void' },
      // 三艘碎片舰的专属立绘（星穹 / 永潮 / 深渊意志）：尺寸比常规船大一圈，
      // 尾焰束数也更多，站在机库里一眼就能看出「这是另一个级别的船」
      { src: ART_ROOT + 'ship_star.png', el: null, ok: false, started: false, h: 248, flame: 'rgba(185,235,255,0.42)', fn: 3, fl: 66, fs: 36, fw: 4.2, gc: 'frost' },
      { src: ART_ROOT + 'ship_tide.png', el: null, ok: false, started: false, h: 256, flame: 'rgba(120,245,215,0.44)', fn: 3, fl: 62, fs: 50, fw: 4.6, gc: 'green' },
      { src: ART_ROOT + 'ship_void.png', el: null, ok: false, started: false, h: 306, flame: 'rgba(255,186,110,0.50)', fn: 4, fl: 74, fs: 56, fw: 5.2, gc: 'ember' }
    ];
    var SHIP_GLOW = { cyan: glowCyan, orange: glowOrange, green: glowGreen, ember: glowEmber, void: glowVoid, frost: glowFrost };

    /* ---------------- 怪物立绘（位图素材） ----------------
     * 六种小怪一张俯视图，尺寸跟着 e.r 走（玩法判定半径不变，只换皮）。
     * kind 里没列出的（boss）继续走原来的 renderBoss。 */
    var ENEMY_ART = {
      jelly:  { src: ART_ROOT + 'en_jelly.png',  el: null, ok: false, started: false, w: 2.6, gc: 'cyan',   aura: 0.30 },
      shrimp: { src: ART_ROOT + 'en_shrimp.png', el: null, ok: false, started: false, w: 2.4, gc: 'cyan',   aura: 0.18 },
      tube:   { src: ART_ROOT + 'en_tube.png',   el: null, ok: false, started: false, w: 2.3, gc: 'orange', aura: 0.34 },
      ray:    { src: ART_ROOT + 'en_ray.png',    el: null, ok: false, started: false, w: 3.2, gc: 'frost',  aura: 0.24, flip: true },
      crab:   { src: ART_ROOT + 'en_crab.png',   el: null, ok: false, started: false, w: 2.6, gc: 'green',  aura: 0.26 },
      urchin: { src: ART_ROOT + 'en_urchin.png', el: null, ok: false, started: false, w: 2.4, gc: 'void',   aura: 0.30 }
    };
    for (var eki in ENEMY_ART) {
      if (ENEMY_ART.hasOwnProperty(eki)) ensureShipArt(ENEMY_ART[eki]);   // 同一套加载器
    }

    /* ---------------- 弹道素材（全部 CC0 免费商用） ----------------
     * 基础六色弹体：Kenney Space Shooter Redux（CC0），原图 9×54 胶囊 + 白芯，按流派染色放大进包。
     * 各舰专属弹体：WENREXA "Laser Bullets"（OpenGameArt，CC0），66 张里挑了 7 张造型差别大的，
     * 按舰船配色重新上色，长轴朝右（绘制时不用再补 90° 旋转）。
     * 战斗中不再用 fillRect 拼弹体，直接贴图 + 叠加发光，弹道立刻「有实体」。 */
    var BULLET_ART = {
      blt_c: { src: ART_ROOT + 'blt_c.png', el: null, ok: false, started: false, glow: 'cyan' },
      blt_o: { src: ART_ROOT + 'blt_o.png', el: null, ok: false, started: false, glow: 'orange' },
      blt_p: { src: ART_ROOT + 'blt_p.png', el: null, ok: false, started: false, glow: 'void' },
      blt_w: { src: ART_ROOT + 'blt_w.png', el: null, ok: false, started: false, glow: 'cyan' },
      blt_i: { src: ART_ROOT + 'blt_i.png', el: null, ok: false, started: false, glow: 'frost' },
      blt_k: { src: ART_ROOT + 'blt_k.png', el: null, ok: false, started: false, glow: 'ember' },
      /* 各舰专属弹体（WENREXA Laser Bullets，CC0）：长轴朝右，绘制时不用再转 90° */
      blt_hunt:  { src: ART_ROOT + 'blt_hunt.png',  el: null, ok: false, started: false, glow: 'orange', axis: 'x' },
      blt_lamp:  { src: ART_ROOT + 'blt_lamp.png',  el: null, ok: false, started: false, glow: 'void',   axis: 'x' },
      blt_maw:   { src: ART_ROOT + 'blt_maw.png',   el: null, ok: false, started: false, glow: 'ember',  axis: 'x' },
      blt_abyss: { src: ART_ROOT + 'blt_abyss.png', el: null, ok: false, started: false, glow: 'cyan',   axis: 'x' },
      blt_star:  { src: ART_ROOT + 'blt_star.png',  el: null, ok: false, started: false, glow: 'cyan',   axis: 'x' },
      blt_tide:  { src: ART_ROOT + 'blt_tide.png',  el: null, ok: false, started: false, glow: 'cyan',   axis: 'x' },
      blt_void:  { src: ART_ROOT + 'blt_void.png',  el: null, ok: false, started: false, glow: 'void',   axis: 'x' },
      /* 大招专属：寒冰锥 / 重炮弹（同样来自 WENREXA 的 CC0 包） */
      blt_ice:   { src: ART_ROOT + 'blt_ice.png',   el: null, ok: false, started: false, glow: 'frost',  axis: 'x' },
      blt_shell: { src: ART_ROOT + 'blt_shell.png', el: null, ok: false, started: false, glow: 'ember',  axis: 'x' },
      /* 三型专属大招的弹体：围猎刃 / 声呐光点 / 吞噬球 / 电弧针 */
      blt_howl:  { src: ART_ROOT + 'blt_howl.png',  el: null, ok: false, started: false, glow: 'orange', axis: 'x' },
      blt_pulse: { src: ART_ROOT + 'blt_pulse.png', el: null, ok: false, started: false, glow: 'cyan',   axis: 'x' },
      blt_maworb:{ src: ART_ROOT + 'blt_maworb.png',el: null, ok: false, started: false, glow: 'ember',  axis: 'x' },
      blt_bolt:  { src: ART_ROOT + 'blt_bolt.png',  el: null, ok: false, started: false, glow: 'void',   axis: 'x' }
    };
    for (var bki in BULLET_ART) {
      if (BULLET_ART.hasOwnProperty(bki)) ensureShipArt(BULLET_ART[bki]);
    }

    function ensureShipArt(b) {
      if (!b || b.started) return;
      b.started = true;
      var im = makeImageEl();
      if (!im) return;
      b.el = im;
      im.onload = function () { b.ok = true; };
      im.onerror = function () { b.ok = false; };
      im.src = b.src;
    }
    for (var sai = 0; sai < SHIP_ART.length; sai++) ensureShipArt(SHIP_ART[sai]);

    // 画一艘船；图没就绪返回 false，交给原来的代码机体
    var hullArtScale = 1;   // 装备页立绘用的缩放（战斗里固定 1）
    function drawShipArt(idx) {
      var a = SHIP_ART[idx];
      if (!a || !a.ok || !a.el) return false;
      var h = a.h * hullArtScale;
      var aspect = (a.el.width || 1) / (a.el.height || 1);
      var w = h * aspect;

      // 船底先垫一层暗影：背景是亮的岩壁时，船要有「压住背景」的体积感
      ctx.fillStyle = 'rgba(2,9,15,0.34)';
      ctx.beginPath();
      ctx.ellipse(0, h * 0.06, w * 0.78, h * 0.62, 0, 0, TAU);
      ctx.fill();

      // 尾焰：先画在船底下，根部会被船身盖住，才不会像插在甲板上
      ctx.globalCompositeOperation = 'lighter';
      for (var fi2 = 0; fi2 < a.fn; fi2++) {
        var t = a.fn === 1 ? 0 : (fi2 / (a.fn - 1) - 0.5);
        var ox = t * a.fs;
        var fl = 0.75 + 0.25 * Math.sin(time * 9.5 + fi2 * 2.1);
        ctx.strokeStyle = a.flame;
        ctx.lineWidth = a.fw;
        ctx.beginPath();
        ctx.moveTo(ox, h * 0.34);
        ctx.quadraticCurveTo(ox * 1.2, h * 0.34 + a.fl * 0.5,
          ox * 0.9 + Math.sin(time * 7 + fi2) * 7, h * 0.34 + a.fl * fl);
        ctx.stroke();
        drawGlow(SHIP_GLOW[a.gc] || glowCyan, ox, h * 0.36, 34, 0.30);
      }
      ctx.globalCompositeOperation = 'source-over';

      ctx.drawImage(a.el, -w / 2, -h * 0.5, w, h);

      // 机身外一圈冷光：深色船压在深色岩壁上时靠这层把轮廓抠出来
      ctx.globalCompositeOperation = 'lighter';
      drawGlow(SHIP_GLOW[a.gc] || glowCyan, 0, 0, w * 1.45, 0.14);
      ctx.globalCompositeOperation = 'source-over';

      // 诱饵灯：亮度还是跟着过载槽走（灯鲈的招牌反馈）
      if (a.lure) {
        var elv = hullEnergy();
        var ovOn = hullOver();
        drawGlow(glowGreen, 0, -h * 0.5 + 14, 26 + 16 * elv, (0.16 + 0.42 * elv) * (ovOn ? 1.35 : 1));
        ctx.fillStyle = ovOn ? 'rgba(235,255,240,0.92)' : 'rgba(180,255,225,' + (0.40 + 0.45 * elv) + ')';
        ctx.beginPath();
        ctx.arc(0, -h * 0.5 + 14, 3 + 2.5 * elv, 0, TAU);
        ctx.fill();
      }
      return true;
    }

    // 画一只怪；图没就绪返回 false，交给原来的代码怪物
    function drawEnemyArt(e) {
      var a = ENEMY_ART[e.kind];
      if (!a || !a.ok || !a.el) return false;
      var W2 = e.r * a.w;
      var H2 = W2 * ((a.el.height || 1) / (a.el.width || 1));
      var ang = 0;
      if (e.kind === 'shrimp') ang = Math.atan2(e.vy, e.vx) - Math.PI / 2;
      else if (e.kind === 'ray') ang = (e.dir || 0) * 0.18 + Math.sin(e.t * 1.7 + e.seed) * 0.06;
      if (ang) ctx.rotate(ang);
      if (a.flip) ctx.scale(1, -1);

      // 生物光：先垫一层，让怪在深色岩壁上先有个「亮点」，再压上本体
      ctx.globalCompositeOperation = 'lighter';
      drawGlow(SHIP_GLOW[a.gc] || glowCyan, 0, 0, W2 * 1.35, a.aura + 0.06 * Math.sin(e.t * 2.2 + e.seed));
      ctx.globalCompositeOperation = 'source-over';

      // 身下一点暗影：亮珊瑚/亮岩壁上，怪才不会糊成一团
      ctx.fillStyle = 'rgba(2,9,15,0.30)';
      ctx.beginPath();
      ctx.ellipse(0, H2 * 0.10, W2 * 0.62, H2 * 0.50, 0, 0, TAU);
      ctx.fill();

      ctx.drawImage(a.el, -W2 * 0.5, -H2 * 0.5, W2, H2);
      return true;
    }
    var bullets = new Pool(function () {
      return { x: 0, y: 0, vx: 0, vy: 0, dmg: 1, r: 8, ov: false, homing: 0, t: 0 };
    });
    var eBullets = new Pool(function () {
      return { x: 0, y: 0, vx: 0, vy: 0, r: 12, t: 0, kind: 0, _pearl: 0 };
    });
    /* 珍珠弹（巨蚌）复用池里的对象，_pearl 是「还有多久炸开」的倒计时。
     * 池不会自动清字段，所以每次取弹统一清零，避免上一轮的珍珠把普通弹变成会爆的。 */
    eBullets.acquire = (function (orig) {
      return function () { var o = orig.call(this); o._pearl = 0; return o; };
    })(eBullets.acquire);
    var enemies = new Pool(function () {
      return {
        kind: 'jelly', x: 0, y: 0, vx: 0, vy: 0, r: 40, hp: 3, maxHp: 3,
        t: 0, phase: 0, phaseT: 0, fireT: 0, arm: 0, seed: 0, flash: 0, isBoss: false,
        slowT: 0, slowF: 0, spawnProt: 0
      };
    });
    var particles = new Pool(function () {
      return { x: 0, y: 0, vx: 0, vy: 0, r: 4, life: 0, ttl: 1, color: 0, kind: 0 };
    });
    var rings = new Pool(function () {
      return { x: 0, y: 0, r: 10, max: 60, life: 0, ttl: 0.5, color: 0 };
    });
    // 击杀掉的光尘：会先弹开、再被玩家吸过去（幸存者类的核心爽感）
    var orbs = new Pool(function () {
      return { x: 0, y: 0, vx: 0, vy: 0, r: 5, val: 1, t: 0, ttl: 5.5, mag: 0 };
    });
    // 终极技召出来的临时僚机（「组装」感就靠它：开大 = 身边多出几个炮口）
    var summons = new Pool(function () {
      return { kind: 0, ang: 0, dist: 0, t: 0, ttl: 0, fireT: 0, pullT: 0, seed: 0, x: 0, y: 0 };
    });
    // 伤害飘字
    var pops = new Pool(function () {
      return { x: 0, y: 0, vy: -60, t: 0, ttl: 0.6, txt: '1', col: 0, sz: 24 };
    });

    /* ---------------- 状态 ---------------- */
    var state = 'ready';           // ready | playing | over
    var overTime = 0;
    var score = 0;
    var best = parseInt(storage.get('deepsea_best'), 10) || 0;
    var wave = 0;                  // 关内第几波（1..STAGE_WAVES）
    var stage = 1;                 // 第几关（关卡制，一关一局）
    var STAGE_WAVES = 5;           // 每关 5 波：前 4 波小怪，第 5 波是 Boss —— 和《向僵尸开炮》一致
    var MAX_STAGE = 20;            // 先做 20 关验证节奏，扩到 188 只是往表里加数据
    var bossRetry = 1;       // Boss 超时重出时用的血量折扣
    var winFlag = false;           // 这一局是「通关」还是「被打死」，结算文案不同
    var guard = 100, guardMax = 100;  // 防线耐久：漏怪先扣它，破了才扣命
    var guardHit = 0;              // 防线被啃的闪白计时
    // 机体血条：把「命 + 防线」合成一条连续血（1 命当 100 血），HUD 只画一根条
    var lifeMax = 5;               // 这一局开局的总命数（画刻度用）
    // 具名套装真正落地的机制（不只是数值）：0 = 没穿上，3/5/6 = 生效件数
    var setFx = { deep: 0, iron: 0, thunder: 0, wind: 0 };
    var setKillCnt = 0;            // 深潜 6 件：累计击杀计数
    var setIronSave = 0;           // 铁壁 6 件：本局还剩几次「防线重铸」
    var setWindT = 0, setWindCd = 0;   // 疾风 5 件：疾风态剩余 / 下次来的倒计时
    var setArcT = 0, setUltT = 0;  // 雷引 5 件：放电间隔 / 大招剩余时长
    var leakCnt = 0;               // 本局漏怪数（难度基准用：同样是通关，漏几只才说明压得够不够紧）
    var mode = 'stage';            // 'stage' 主线（一关一局） / 'endless' 无尽（无限波）
    var endlessBoss = 0;           // 无尽：本局已清掉的 Boss 数，每清一只全场上一个台阶（×2）
var lastVolleyN = 0;           // 上一轮真正打出去的弹数（调试/回归用）
var lastVolleyDmg = 0;
var aimA = -Math.PI / 2;       // 初始舰的枪口朝向：平滑追最近的敌人，不逐发硬切
    // 主页选中的关卡（1..已解锁）。和 meta.bestStage 分开：bestStage 是「推到哪了」，
    // pickStage 是「这一局想打哪关」——有了它，玩家才能回头刷旧关攒核心
    var pickStage = 0;
    // 回到主页时的到账提示（结算的核心已经进了 meta.cores，这里只是把它「说一遍」）
    var homeToast = null;
    var eqToast = { t: 0, txt: '', col: '' };   // 洗练结果飘字
    // 招募结果面板：以前抽完只飘一行小字，玩家根本看不清这 10 抽里出了什么
    var pullSheet = null;      // { list:[{frag,cores,card,pity}], t }
    var lastPull = null;       // { frag, cores, cards, n } 关掉面板后商店页仍留一条
    var waveTimer = 0;
    var waveKills = 0;      // 本波击杀数，结算和 HUD 用
    var killCardAcc = 0;    // 击杀攒卡：累计到 KILL_CARD_NEED 就多给一张
    // 固定阈值会失控：卡多 → 火强 → 杀更多 → 卡更多（实测一局 63 张，Lv41）。
    // 所以阈值每次触发就往上抬一点：前期一分钟几张很爽，后期自然收敛，
    // 等级最终压在 Lv30 上下，不会把卡池刷空
    var KILL_CARD_NEED = 130;
    var KILL_CARD_STEP = 22;
    var bossWaiting = 0;    // Boss 已存在多久（兜底放行用）
    var spawnTimer = 0;
    var bossAlive = false;
    var shake = 0;
    var zoomPunch = 0;         // 屏幕径向冲击：世界层绕屏幕中心放大再弹回（0..1，衰减）
    var zoomPunchRGB = '255,240,210';
    var slowT = 0;             // 子弹时间剩余（真实秒）；>0 时世界 dt 打折
    var slowAmt = 0.42;
    function shockPunch(amt, rgb) {
      if (amt > zoomPunch) zoomPunch = amt;
      if (rgb) zoomPunchRGB = rgb;
    }
    var redFlash = 0;
    var time = 0;
    var combo = 0;         // 连杀计数（1.8 秒内不断击杀就累加）
    var comboT = 0;
    var comboPulse = 0;    // 里程碑时连杀大字弹一下
    var graze = 0;         // 擦弹次数
    var grazeFlash = 0;
    var hintT = 0;         // 开局操作提示的剩余时间（只在进局后头两秒多给一次）

    // 三台僚机炮台：固定挂在左 / 右 / 后，各自独立升级（0 = 没挂载，最高 3 级）。
    // 每升一级伤害 +55%、射速 +10%；升到 3 级是这台炮台的「终极形态」。
    var wingLv = [0, 0, 0];
    var wingFireT = [0, 0, 0];
    var wingPos = [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }];
    var wingInit = [false, false, false];
    var WING_TYPES = [
      {
        id: 'wing_slow', name: '减速弹', col: 'rgba(140,220,255,',
        rate: 0.52, spd: 1200, dmgMul: 0.42, cold: 0.4, elem: 'frost',
        ult: '绝对零度', ultDesc: '命中直接冻结 1.2 秒（Boss 只吃减速）'
      },
      {
        id: 'wing_burn', name: '燃烧弹', col: 'rgba(255,172,92,',
        rate: 0.46, spd: 1180, dmgMul: 0.34, burn: 1, elem: 'flame',
        ult: '火墙', ultDesc: '命中点留下火墙，3 秒内持续烧周围一圈'
      },
      {
        id: 'wing_rend', name: '破甲弹', col: 'rgba(255,132,190,',
        rate: 0.60, spd: 1350, dmgMul: 0.30, rend: 1, elem: 'phys',
        ult: '深层撕裂', ultDesc: '破甲从 +25% 提到 +50%，两发叠加可到 +75%'
      }
    ];
    var WING_OFF = [{ x: -98, y: 26 }, { x: 98, y: 26 }, { x: 0, y: 92 }];

    var player = {
      x: W / 2, y: H - 260, tx: W / 2, ty: H - 260,
      energy: CFG.energyStart, lives: CFG.lives,
      invuln: 0, fireT: 0, hurtFlash: 0,
      overload: 0, overloadT: 0,
      // 舰体朝向（世界弧度，-PI/2 = 船头朝上）：跟着移动方向转
      faceA: -Math.PI / 2, turnV: 0, bank: 0
    };

    /* ------------------------------------------------------------------ *
     * 战机终极技能（第三条槽，独立于过载）
     * 击杀充能、满了自动放——本作主打单手走位，不要求玩家多按一个键
     * ------------------------------------------------------------------ */
    /* ------------------------------------------------------------------ *
     * 飞船（等价于《向僵尸开炮》的「核心/皮肤」）：决定开局自带哪个终极技、
     * 以及基础属性的偏向。越贵越强，但强度差控制在 20% 上下——
     * 差距再大就变成「没买就玩不了」，那是付费游戏的逻辑，不是 IAA 的
     * ------------------------------------------------------------------ */
    // gun = 这艘飞船的「弹道性格」：同样是自动开火，换船是换一种射击方式，
    // 不只是数值差。参考雷霆战机那套「初始机、散射机、追踪机、重炮机」的分支。
    var SHIPS = [
      {
        id: 's_deep', name: '深潜者', tag: '初始', cost: 0, ult: 0, gun: 'straight',
        dmg: 1.00, rate: 1.00, hull: 0, ultNeed: 1.0,
        note: '潮汐裂阵 · 召三卫环绕',
        trait: 't_deep', traitName: '潮汐蓄力', traitDesc: '久不受伤，伤害一路上浮到 +25%'
      },
      {
        id: 's_hunt', name: '猎杀者', tag: '速攻', cost: 520, req: 3, ult: 1, gun: 'spread',
        dmg: 0.94, rate: 1.14, hull: 0, ultNeed: 1.0,
        note: '猎食编队 · 双犬侧追',
        trait: 't_hunt', traitName: '猎食标记', traitDesc: '连打 3 次即标记，被标记者吃的伤害 +40%，死时炸成碎片'
      },
      {
        id: 's_lamp', name: '灯鲸', tag: '追踪', cost: 1400, req: 8, ult: 2, gun: 'homing',
        dmg: 1.08, rate: 0.96, hull: 0, ultNeed: 1.0,
        note: '灯笼鱼群 · 3 只诱饵鱼',
        trait: 't_lamp', traitName: '诱饵光场', traitDesc: '诱饵灯会把敌方子弹吸走，每吸一颗换 4 点能量'
      },
      {
        id: 's_maw', name: '巨口', tag: '重炮', cost: 3200, req: 14, ult: 3, gun: 'heavy',
        dmg: 1.22, rate: 0.86, hull: 1, ultNeed: 1.0,
        note: '吞噬风暴 · 巨颚悬顶',
        trait: 't_maw', traitName: '吞噬处决', traitDesc: '血少于 18% 的直接吞掉，每吞一只伤害 +5%（最多 +50%）'
      },
      {
        id: 's_abyss', name: '深渊', tag: '终阶', cost: 6500, req: 20, ult: 4, gun: 'beam',
        dmg: 1.15, rate: 1.10, hull: 2, ultNeed: 0.80,
        note: '深渊裂空 · 四影交叉',
        trait: 't_abyss', traitName: '深渊裂口', traitDesc: '每 10 秒撕开裂口拽住敌人持续腐蚀，你冲进去瞬间充满能'
      },
      /* ---- 典藏级（碎片兑换，不能用核心买）----
       * 定位：这三台是「超模机」，换出来就该是压着常规船打的存在。
       * 常规最强「深渊」dmg1.15 × rate1.10 ≈ 1.27；星穹 ≈ 5.6、永潮 ≈ 6.5、
       * 超典藏「深渊意志」≈ 14，而且它们的大招还额外吃 ultMul（见下面 fireUlt 的 nova）。
       * 面板只是明面上的，真正拉开的是「大招整屏一发」和「特性带真伤」。 */
      {
        id: 's_star', name: '星穹', tag: '典藏', cost: 0, frag: 300, ult: 5, gun: 'beam', artIdx: 5,
        dmg: 4.60, rate: 1.22, hull: 4, ultNeed: 0.42,
        ultMul: 2.2, sumMul: 1.8, novaMul: 1.0, traitCd: 8,
        note: '吸星 · 每 8 秒吞掉全场敌弹，顺手炸一发',
        trait: 't_star', traitName: '吸星力场', traitDesc: '每 8 秒吸走全场敌弹，吸到多少就炸多大一圈，同时把大招充满'
      },
      {
        id: 's_tide', name: '永潮', tag: '典藏', cost: 0, frag: 300, ult: 6, gun: 'spread', artIdx: 6,
        dmg: 3.40, rate: 1.90, hull: 4, ultNeed: 0.42,
        ultMul: 2.4, sumMul: 2.2, novaMul: 0.8, traitCd: 10,
        note: '潮涌 · 每 10 秒一圈穿透环弹',
        trait: 't_wave', traitName: '潮涌', traitDesc: '每 10 秒放一圈 16 发穿透环弹，环弹不是光效，是真吃伤害'
      },
      {
        id: 's_void', name: '深渊意志', tag: '超典藏', cost: 0, frag: 1000, ult: 7, gun: 'beam', artIdx: 7,
        dmg: 15.40, rate: 1.20, hull: 6, ultNeed: 0.26,
        ultMul: 7.0, sumMul: 6.0, novaMul: 3.0, traitCd: 4,
        note: '虚空 · 吸弹与环弹一起来，还多一层全屏爆',
        trait: 't_void', traitName: '虚空统御', traitDesc: '每 4 秒吸弹 + 环弹同时来，两条机制叠着打，还顺手补一发全屏'
      }
    ];

    /* ------------------------------------------------------------------ *
     * 终极技「强化」三选一（第 9 张卡）
     * 原来这张是三选「换哪个终极技」。飞船定死大招之后，这里改成
     * 三选「这个大招往哪个方向长」，选卡的爽点还在，也不会和飞船打架
     * ------------------------------------------------------------------ */
    var ULT_UPGRADES = [
      {
        id: 'u_dmg', name: '过载弹头', tag: '终极强化', global: true, rar: 'legend',
        desc: '终极技威力 +55%，一次就能改变战局',
        apply: function () { ultDmgMul *= 1.55; }
      },
      {
        id: 'u_need', name: '深渊共鸣', tag: '终极强化', global: true, rar: 'epic',
        desc: '终极技充能需求 −28%，一局能多放一次',
        apply: function () { ultNeedMul *= 0.72; }
      },
      {
        id: 'u_dur', name: '持续燃烧', tag: '终极强化', global: true, rar: 'epic',
        desc: '终极技持续时间 / 作用范围 +40%',
        apply: function () { ultDurMul *= 1.40; }
      }
    ];
    var ultDmgMul = 1;       // 由「过载弹头」放大
    var ultNeedMul = 1;      // 由「深渊共鸣」缩小
    var ultDurMul = 1;       // 由「持续燃烧」放大

    var ULT_NEED = 140;            // 约 140 只怪一次（一局 3–4 次，不能太频繁否则难度就崩了）
    var ULT = [
      {
        id: 'ult_tide', name: '潮汐裂阵', tag: '终极', style: 4, cardStyle: 4,
        desc: '召 3 架潮汐卫环绕 9 秒；开大掀起三重潮环，下半屏直接裂开，上半屏被推退并减速'
      },
      {
        id: 'ult_pack', name: '猎食编队', tag: '终极', style: 0, cardStyle: 0,
        desc: '召 2 架猎犬贴两侧追射 9 秒，机体狂化；开大瞬间两翼六发围猎刃交叉封屏，再按元素补射'
      },
      {
        id: 'ult_lure', name: '灯笼鱼群', tag: '终极', style: 3, cardStyle: 3,
        desc: '召出 3 只诱饵鱼环绕 16 秒，自动咬最近的敌人；开大瞬间一圈声呐脉冲四散铺开'
      },
      {
        id: 'ult_devour', name: '吞噬风暴', tag: '终极', style: 2, cardStyle: 2,
        desc: '召 1 架巨颚悬在正上方 10 秒，吸怪、吞小的、吐重炮弹；开大吐出一颗巨型吞噬球碾穿一路'
      },
      {
        id: 'ult_rift', name: '深渊裂空', tag: '终极', style: 1, cardStyle: 1,
        desc: '召 4 架菱形残影绕圈 12 秒；四影合流成一束深渊光柱竖切上半屏，再补一道横扫'
      },
      {
        id: 'ult_star', name: '星陨天幕', tag: '终极', style: 5, cardStyle: 5,
        desc: '12 颗陨星按敌群位置砸下，中心再补一颗巨型星核；落点留下燃烧的星痕'
      },
      {
        id: 'ult_wave', name: '永潮淹没', tag: '终极', style: 6, cardStyle: 6,
        desc: '三道潮墙贴着屏幕从下往上推，推过的地方整片清掉；同时卷起漩涡把敌人往里拽'
      },
      {
        id: 'ult_void', name: '虚空坍缩', tag: '终极', style: 7, cardStyle: 7,
        desc: '先开黑洞把整屏敌人吸成一堆，2 秒后坍缩引爆，再反吐一圈虚空碎星'
      }
    ];
    var ultType = 0;               // 默认带深渊脉冲
    var ultCharge = 0;
    var ultBtnFlash = 0;      // 大招放出去后按钮上那一下爆闪
    var ultFx = 0;                 // 触发瞬间的全屏白光
    var frenzyT = 0;               // 猎食狂潮剩余秒数
    var lureT = 0;                 // 诱饵鱼群剩余秒数
    var lureHitT = [0, 0, 0];      // 每只鱼自己的咬合冷却
    var ultGiven = false;          // 本局是否已经发过终极技三选一
    var ultBeamT = 0;              // 「合成激光」剩余秒数
    var ultBeamTick = 0;           // 激光的伤害节拍
    var ultBeamPow = 0;            // 激光每跳伤害
    var ultBeamX = 0;              // 激光的横向位置（跟随开大时的舰体）
    var ultSweepT = 0;             // 「裂空横斩」的观感残留秒数
    var ultSweepY = 0;             // 横斩刃线的当前高度（往上扫）
    var ultSlashLeft = 0;          // 还剩几刀（超典藏三连斩）
    var ultSlashT = 0;             // 下一刀的倒计时
    // 星陨 / 潮墙 / 虚空坍缩：三个新大招的实体
    var ultMeteors = [];           // { x, y, vy, ty, r, pow }
    var ultWaves = [];             // { y, pow, hit:[敌人] }
    var ultVoidT = 0;              // 黑洞吸附剩余秒数
    var ultVoidDur = 0;
    var ultVoidX = 0, ultVoidY = 0;
    var ultVoidPow = 0;
    var ultVoidTick = 0;
    var ultVoidBoom = true;        // 坍缩引爆是否已结算（true = 空闲/没在吸，开局必须先为 true，否则第一帧就会白炸一次）

    /* ------------------------------------------------------------------ *
     * 局外科技 / 装备（存本地，跨局生效）
     * 这是《向僵尸开炮》的第二条曲线：局内攒核心 → 局外变强 → 下一局起手更顺
     * ------------------------------------------------------------------ */
    var META_KEY = 'deepsea_meta_v1';
    var TECH = [
      { id: 'gun', name: '炮术', pw: '子弹伤害', per: 0.06, max: 5 },
      { id: 'cd', name: '循环', pw: '射击间隔', per: -0.04, max: 5 },
      { id: 'hull', name: '船体', pw: '命数', per: 1, max: 2 },
      { id: 'mag', name: '磁力', pw: '光尘吸附', per: 0.14, max: 5 },
      { id: 'cap', name: '蓄能', pw: '初始能量', per: 9, max: 5 }
    ];
    var GEARS = [
      { name: '空槽', desc: '不带挂件' },
      { name: '诱饵灯', desc: '开局 1.6 秒无敌 · 光尘额外 +1 能量' },
      { name: '高压罐', desc: '过载时长 +35%' },
      { name: '磁力锚', desc: '光尘吸附范围 +60%' }
    ];

    /* ---------------- 六部位装备（局外第二条曲线） ----------------
     * 《向僵尸开炮》真正让人能推几百关的不是「技能」，是装备数值。我们只有 20 关，
     * 但第 15 关以后照样卡——因为 5 项科技全满才 +30% 伤害。这里补 6 个部位当主增长源。
     * 每个部位一个词条，可花核心洗练：只把「数值」往这一档品质的上限抬，
     * 品质本身只由掉落决定（白件洗不出紫件），这样数值和品质两套东西不会互相打脸。
     * ---------------------------------------------------------- */
    var EQ_SLOTS = [
      { id: 'muzzle', name: '炮口', stat: 'dmg', unit: 'pct', lo: 0.06, hi: 0.34, pw: '伤害', desc: '子弹伤害' },
      { id: 'shell', name: '外壳', stat: 'guard', unit: 'int', lo: 8, hi: 46, pw: '防线', desc: '防线耐久' },
      { id: 'gearbox', name: '齿轮', stat: 'rate', unit: 'pct', lo: 0.04, hi: 0.22, pw: '射速', desc: '射击间隔' },
      { id: 'lens', name: '透镜', stat: 'bullet', unit: 'pct', lo: 0.08, hi: 0.42, pw: '弹体', desc: '弹体尺寸' },
      { id: 'coil', name: '线圈', stat: 'energy', unit: 'int', lo: 4, hi: 22, pw: '能量', desc: '初始能量' },
      { id: 'fin', name: '尾鳍', stat: 'ult', unit: 'pct', lo: 0.05, hi: 0.28, pw: '充能', desc: '终极充能速度' }
    ];
    // 品质只决定「数值落在区间多高的位置」，所以要跟洗练成本一起看：
    // 传说只洗一次不可能，它得是几十次洗练里撞出来的那一下
    // 品质差距现在全部由「数值区间」表达（见下面的 EQ_VR），mul 不再二次打折
    var EQ_RAR = [
      { name: '普通', mul: 1.00, cost: 30, col: 'rgba(120,200,255,', light: 'rgba(160,220,255,' },
      { name: '稀有', mul: 1.00, cost: 90, col: 'rgba(190,150,255,', light: 'rgba(215,185,255,' },
      { name: '史诗', mul: 1.00, cost: 220, col: 'rgba(255,214,120,', light: 'rgba(255,232,170,' },
      { name: '传说', mul: 1.00, cost: 460, col: 'rgba(255,150,80,', light: 'rgba(255,190,140,' }
    ];
    // 每档品质吃「满值的哪一段」：区间刻意留缝、不重叠，
    // 所以紫件最差的一件也比蓝件最好的一件高，换品质是看得见的提升，不是换个颜色
    var EQ_VR = [
      [0.00, 0.42],   // 普通：满值的 0 ~ 42%
      [0.44, 0.66],   // 稀有：44 ~ 66%
      [0.68, 0.88],   // 史诗：68 ~ 88%
      [0.92, 1.00]    // 传说：92 ~ 100%
    ];
    function rqV(r) {
      var seg = EQ_VR[Math.max(0, Math.min(EQ_VR.length - 1, r | 0))];
      var u = Math.max(Math.random(), Math.random() * 0.80);   // 略偏上段，别每次都贴底
      return clamp(seg[0] + (seg[1] - seg[0]) * u, 0, 1);
    }
    // 老存档迁移：旧版数值是全域随机，读进来先夹回它自己品质那一段
    function rqClampV(v, r) {
      if (!(v > 0) || r < 0) return v;
      var seg = EQ_VR[Math.max(0, Math.min(EQ_VR.length - 1, r | 0))];
      return Math.max(seg[0], Math.min(seg[1], v));
    }
    // 演示/测试用：在该品质区间内取第 t 档（0=最差、1=最好），保证画面上的数值和品质对得上
    function rqDemoV(r, t) {
      var seg = EQ_VR[Math.max(0, Math.min(EQ_VR.length - 1, r | 0))];
      return seg[0] + (seg[1] - seg[0]) * clamp(t, 0, 1);
    }
    function blankEq() {
      var a = [];
      for (var i = 0; i < 6; i++) a.push({ v: 0, r: -1, lv: 0 });   // v=0 且 r=-1 = 空槽
      return a;
    }

    /* ---------------- 装备词缀 ----------------
     * 光有「+22% 伤害」玩家是没感觉的，所以每件装备再挂一条「特性」：
     * 稀有起才有（普通件只有主数值），品质越高这条特性越狠。
     * 洗练会把词缀一起重掷——洗的不只是数字，是这件装备「变成什么」。
     * 特性全部落在战斗里已有的乘数上，所以是真生效，不是写给人看的说明。
     * ---------------------------------------------------------- */
    var EQ_AFFIX = [
      [   // 0 炮口：往外打的东西
        { k: 'pierce', nm: '穿甲', sh: '穿透', b: 1, unit: 'cnt', ds: '子弹额外穿透' },
        { k: 'dmg', nm: '超载', sh: '威力', b: 0.15, unit: 'pct', ds: '子弹威力提升' }
      ],
      [   // 1 外壳：扛
        { k: 'guard', nm: '护壁', sh: '防线', b: 25, unit: 'flat', ds: '防线上限增加' },
        { k: 'energy', nm: '储能', sh: '能量', b: 20, unit: 'flat', ds: '开局能量增加' }
      ],
      [   // 2 齿轮：节奏
        { k: 'rate', nm: '速射', sh: '射速', b: 0.10, unit: 'pct', ds: '射击间隔缩短' },
        { k: 'spread', nm: '散射', sh: '多发', b: 1, unit: 'cnt', ds: '每轮多射' }
      ],
      [   // 3 透镜：聚焦
        { k: 'pierce', nm: '聚焦', sh: '穿透', b: 1, unit: 'cnt', ds: '子弹额外穿透' },
        { k: 'spread', nm: '折射', sh: '多发', b: 1, unit: 'cnt', ds: '每轮多射' }
      ],
      [   // 4 线圈：充能
        { k: 'energy', nm: '预燃', sh: '能量', b: 30, unit: 'flat', ds: '开局能量增加' },
        { k: 'ultneed', nm: '整流', sh: '充能', b: 0.12, unit: 'pct', ds: '大招充能需求降低' }
      ],
      [   // 5 尾鳍：大招
        { k: 'ultdur', nm: '延伸', sh: '持续', b: 0.25, unit: 'pct', ds: '大招持续时间延长' },
        { k: 'ultneed', nm: '共鸣', sh: '充能', b: 0.10, unit: 'pct', ds: '大招充能需求降低' }
      ]
    ];
    // 词缀序号：新存档直接存在 ak 上；老存档没有 ak，就用部位+数值稳定推一个（不会每次刷新都变）
    function eqAfIdx(i, e) {
      if (!e || e.r < 1 || e.v <= 0) return -1;
      var n = EQ_AFFIX[i].length;
      if (e.ak !== undefined && e.ak !== null) return e.ak % n;
      return (i + Math.round((e.v || 0) * 10)) % n;
    }
    function eqAf(i, e) {
      var k = eqAfIdx(i, e);
      if (k < 0) return null;
      var def = EQ_AFFIX[i][k];
      var mul = (1 + (e.r - 1) * 0.35) * (e.q || 1);          // 稀有 1.0 / 史诗 1.35 / 传说 1.7；副本件再 ×1.25
      var m = def.unit === 'cnt' ? Math.max(1, Math.round(def.b * mul)) : def.b * mul;
      var txt = def.unit === 'pct' ? '+' + Math.round(m * 100) + '%'
        : '+' + Math.round(m);
      return { k: def.k, nm: def.nm, sh: def.sh, ds: def.ds, m: m, txt: txt, col: EQ_RAR[e.r].light + '0.95)' };
    }
    // 全身词缀汇总（开局一次性读进战斗参数）
    function eqAffixSum() {
      var s = { pierce: 0, dmg: 0, guard: 0, energy: 0, rate: 0, spread: 0, ultneed: 0, ultdur: 0 };
      for (var i = 0; i < 6; i++) {
        var a = eqAf(i, meta.eq[i]);
        if (!a) continue;
        s[a.k] = (s[a.k] || 0) + a.m;
      }
      // 具名套装也并进来：同套 3/6 件的加成走同一条通道，最终都落到战斗参数上
      var ns = eqNamedSet();
      for (var nk in ns) {
        if (nk === 'list' || !ns.hasOwnProperty(nk)) continue;
        if (ns[nk]) s[nk] = (s[nk] || 0) + ns[nk];
      }
      return s;
    }
    function blankLocks() {
      var a = [];
      for (var i = 0; i < 6; i++) a.push(0);
      return a;
    }

    /* ---------------- 战机强化 ----------------
     * 船只是「底座」，同一艘船也能被养起来：每级 +5% 伤害、射速微升，每 3 级多 1 条命。
     * 这样「买船」和「养船」是两条独立的花钱方向：买船换弹道手感，养船直接抬基础属性。
     * ---------------------------------------------------------- */
    var SHIP_MAX_LV = 10;
    var BAG_MAX = 12;                       // 背包 12 格，正好对上装备页那 3×4 的格子
    function blankShipLv() {
      var a = [];
      for (var i = 0; i < SHIPS.length; i++) a.push(0);
      return a;
    }
    function shipLvOf(i) {
      return (meta.shipLv && meta.shipLv[i]) || 0;
    }
    function shipUpCost(i) {
      return 60 + shipLvOf(i) * 55;        // 60 / 115 / 170 … 满 10 级累计 3075
    }
    function upShip(i) {      if (shipLvOf(i) >= SHIP_MAX_LV) return -2;
      var c = shipUpCost(i);
      if (meta.cores < c) return -1;
      meta.cores -= c;
      meta.shipLv[i] = shipLvOf(i) + 1;
      taskBump('shipUp');
      saveMeta();
      sfx('kill', 0.9);
      return meta.shipLv[i];
    }

    /* ---------------- 开局核心：决定这一局先给你哪条线 ----------------
     * 原来是纯随机抽，一局里想凑出「光刺 + 光爆」这种联动基本靠运气。
     * 现在开局选一个核心（免费、随时切），rollCards 里给它绑定的流派加权。
     * 这一层解决的是「构筑有意图」，而不是「抽到什么算什么」。
     * ---------------------------------------------------------- */
    var CORE_SKINS = [
      { id: 'c_shard', name: '刺核', tag: '开路', line: 'shard', twin: 'laser', col: 'rgba(80,245,205,0.9)', desc: '开局必出裂浪 · 湮灭加权' },
      { id: 'c_arc', name: '雷核', tag: '连锁', line: 'arc', twin: 'laser', col: 'rgba(130,200,255,0.9)', desc: '开局必出雷链 · 湮灭加权' },
      { id: 'c_frost', name: '霜核', tag: '控场', line: 'frost', twin: 'arc', col: 'rgba(160,225,255,0.9)', desc: '开局必出霜咒 · 雷链加权' },
      { id: 'c_flame', name: '焰核', tag: '轰击', line: 'flame', twin: 'gravity', col: 'rgba(255,145,90,0.9)', desc: '开局必出陨火 · 黑洞加权' },
      { id: 'c_seek', name: '猎核', tag: '追击', line: 'seek', twin: 'shard', col: 'rgba(185,255,160,0.9)', desc: '开局必出追猎 · 裂浪加权' }
    ];
    function coreSkin() { return CORE_SKINS[meta.core] || CORE_SKINS[0]; }

    // 装备等级：洗练决定「词条好坏」，升级决定「这件装备本身多强」。
    // 两条独立的钱路——洗穷了还能靠升级稳定变强，升级满了再去洗更好的词条。
    var EQ_MAX_LV = 10;
    function eqLvOf(i) {
      var e = meta.eq && meta.eq[i];
      return (e && e.lv) || 0;
    }
    function eqLvMul(i) { return 1 + eqLvOf(i) * 0.10; }   // 每级 +10%，满 10 级翻一倍
    function eqUpCost(i) { return 30 + eqLvOf(i) * 8; }    // 30 → 102，满 10 级累计 660
    function upEq(i) {
      var e = meta.eq[i];
      if (!e || e.r < 0 || e.v <= 0) return -3;            // 空槽不能升
      if (eqLvOf(i) >= EQ_MAX_LV) return -2;
      var c = eqUpCost(i);
      if (meta.cores < c) return -1;
      meta.cores -= c;
      e.lv = eqLvOf(i) + 1;
      taskBump('eqUp');
      saveMeta();
      sfx('kill', 0.9);
      return e.lv;
    }

    /* ---------------- 资源退回 ----------------
     * 强化成本只跟「当前等级」有关（见上面三个 cost 公式），所以退的时候
     * 不需要记每一笔花费，按等级把累计成本反推出来即可，老存档也算得对。
     * 退 80%，剩下的 20% 当手续费——反复退了再升是亏的。
     * ------------------------------------------ */
    function shipSpentOf(i) {
      var s = 0;
      for (var l = 0; l < shipLvOf(i); l++) s += 60 + l * 55;
      return s;
    }
    function eqSpentOf(i) {
      var s = 0;
      for (var l = 0; l < eqLvOf(i); l++) s += 30 + l * 8;
      return s;
    }
    function techSpentOf(t) {
      var s = 0, cur = (t && meta.tech[t.id]) || 0;
      for (var l = 0; l < cur; l++) s += 40 + l * 35;
      return s;
    }
    function refund80(v) { return Math.floor(v * 0.8); }
    function resetShip(i) {
      if (!shipLvOf(i)) return -1;
      var rf = refund80(shipSpentOf(i));
      meta.shipLv[i] = 0;
      meta.cores += rf;
      saveMeta();
      return rf;
    }
    function resetEq(i) {
      var e = meta.eq[i];
      if (!e || !eqLvOf(i)) return -1;
      var rf = refund80(eqSpentOf(i));
      e.lv = 0;
      meta.cores += rf;
      saveMeta();
      return rf;
    }
    function resetTech(id) {
      if (!meta.tech[id]) return -1;
      var t = null;
      for (var i = 0; i < TECH.length; i++) if (TECH[i].id === id) t = TECH[i];
      if (!t) return -1;
      var rf = refund80(techSpentOf(t));
      meta.tech[id] = 0;
      meta.cores += rf;
      saveMeta();
      return rf;
    }

    // 单件装备的实际数值（不含套装共鸣）：背包对比、一键最优都靠它
    // 装备在背包 / 身上 / 存档之间搬运时统一走这个拷贝，
    // 少一个字段就会出现「穿上就丢套装、重启就掉强化」的隐形 bug
    function eqCopy(src) {
      var s = src || {};
      var o = {
        v: s.v, r: s.r, lv: s.lv || 0,
        ak: s.ak === undefined ? null : s.ak,
        st: s.st === undefined ? null : s.st,
        sl: s.sl || 1,
        q: s.q || 1,          // 副本强化倍率（普通掉落恒为 1）
        dn: s.dn || 0         // 来自第几层副本，0 = 主线掉落
      };
      if (s.slot !== undefined && s.slot !== null) o.slot = s.slot;   // 背包装备要带部位
      return o;
    }
    function eqOne(i, e) {
      if (!e || e.r < 0 || e.v <= 0) return 0;
      var s = EQ_SLOTS[i];
      var frac = s.lo + (s.hi - s.lo) * e.v;
      return frac * EQ_RAR[e.r].mul * (1 + (e.lv || 0) * 0.10) * (e.q || 1);
    }
    /* 套装共鸣：同品质穿得越多，整身的加成就越强。
       这是「除了数值还有一套东西」——攒到 3 件同品质立刻能感觉到整身变强，
       6 件同品质是长期目标（传说 6 件几乎是传说）。*/
    /* 具名套装：穿同名 3 件 / 6 件各触发一档。
       掉落时按「当时打到第几关」记一个 sl，越深的关掉下来的套装同一档数值越高（1 + (sl-1)*5%）。 */
    var EQ_SETS = [
      { id: 0, nm: '深潜', tag: '火力', col: 'rgba(255,140,90,',
        e3: { dmg: 0.08 }, e5: {}, e6: { dmg: 0.18, pierce: 1 },
        d3: '攻击 +8%', d5: '撕裂：命中 25% 概率撕开伤口，4 秒内多挨 22%',
        d6: '猎杀洪流：每 8 杀拉一次 4.5 秒深渊过载' },
      { id: 1, nm: '铁壁', tag: '生存', col: 'rgba(120,200,255,',
        e3: { hp: 0.15 }, e5: {}, e6: { hp: 0.30 },
        d3: '血量 +15%', d5: '反震：啃防线的怪自己也要挨一口很重的',
        d6: '防线重铸：防线归零不扣命，改回 60%（每局 2 次）+ 清弹幕' },
      { id: 2, nm: '雷引', tag: '大招', col: 'rgba(190,150,255,',
        e3: { ultneed: 0.10 }, e5: {}, e6: { ultneed: 0.22 },
        d3: '大招需求 −10%', d5: '雷链：大招期间每 1.2 秒一道电弧，链 3 个',
        d6: '雷暴：放电间隔缩到 0.7 秒，链 5 个，伤害 +60%' },
      { id: 3, nm: '疾风', tag: '射速', col: 'rgba(140,255,190,',
        e3: { rate: 0.09 }, e5: {}, e6: { rate: 0.18 },
        d3: '射速 +9%', d5: '风压：每 9 秒自动进一次疾风态',
        d6: '疾风态里多发 +2，子弹拉成金色长条' }
    ];
    // 四套装备各一个专属徽记，牌面上不用读字就能分开：
    // 深潜＝鱼叉（往下扎）、铁壁＝六边盾、雷引＝闪电、疾风＝三片风叶
    function drawSetBadge(sid, cx, cy, s, a, col) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.globalAlpha = a;
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1.2, s * 0.13);
      if (sid === 0) {
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.lineTo(0, s * 0.9);
        ctx.moveTo(-s * 0.60, -s * 0.18);
        ctx.lineTo(0, -s);
        ctx.lineTo(s * 0.60, -s * 0.18);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-s * 0.34, s * 0.44);
        ctx.lineTo(0, s * 0.74);
        ctx.lineTo(s * 0.34, s * 0.44);
        ctx.stroke();
      } else if (sid === 1) {
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.lineTo(s * 0.82, -s * 0.48);
        ctx.lineTo(s * 0.82, s * 0.46);
        ctx.lineTo(0, s);
        ctx.lineTo(-s * 0.82, s * 0.46);
        ctx.lineTo(-s * 0.82, -s * 0.48);
        ctx.closePath();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-s * 0.40, 0);
        ctx.lineTo(s * 0.40, 0);
        ctx.stroke();
      } else if (sid === 2) {
        ctx.beginPath();
        ctx.moveTo(-s * 0.26, -s);
        ctx.lineTo(s * 0.48, -s * 0.06);
        ctx.lineTo(s * 0.08, -s * 0.06);
        ctx.lineTo(s * 0.26, s);
        ctx.lineTo(-s * 0.48, s * 0.02);
        ctx.lineTo(-s * 0.08, s * 0.02);
        ctx.closePath();
        ctx.stroke();
      } else if (sid === 3) {
        for (var sb3 = 0; sb3 < 3; sb3++) {
          var an3 = sb3 * TAU / 3 - Math.PI / 2;
          ctx.beginPath();
          ctx.arc(0, 0, s * 0.74, an3, an3 + 0.95);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.20, 0, TAU);
        ctx.stroke();
      } else {
        // 散件（没有套装归属）：菱形碎片标记，跟套装的叉/盾/闪/风一眼就能分开
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.72);
        ctx.lineTo(s * 0.72, 0);
        ctx.lineTo(0, s * 0.72);
        ctx.lineTo(-s * 0.72, 0);
        ctx.closePath();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.28);
        ctx.lineTo(s * 0.28, 0);
        ctx.lineTo(0, s * 0.28);
        ctx.lineTo(-s * 0.28, 0);
        ctx.closePath();
        ctx.stroke();
      }
      ctx.restore();
    }
    // 套装纹理：铺在卡片里的一层很淡的底纹，也是「哪套」的第二道线索
    function drawSetPattern(sid, r, a) {
      ctx.save();
      ctx.globalAlpha = a;
      ctx.strokeStyle = sid >= 0 && EQ_SETS[sid] ? EQ_SETS[sid].col + '1)' : 'rgba(160,200,210,1)';
      ctx.lineWidth = 2;
      var x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
      if (sid === 0) {
        for (var i = -2; i < 6; i++) {
          ctx.beginPath();
          ctx.moveTo(x0 + i * 34, y1);
          ctx.lineTo(x0 + i * 34 + r.h, y0);
          ctx.stroke();
        }
      } else if (sid === 1) {
        for (var gy2 = y0 + 18; gy2 < y1; gy2 += 26) {
          ctx.beginPath(); ctx.moveTo(x0, gy2); ctx.lineTo(x1, gy2); ctx.stroke();
        }
        for (var gx2 = x0 + 26; gx2 < x1; gx2 += 34) {
          ctx.beginPath(); ctx.moveTo(gx2, y0); ctx.lineTo(gx2, y1); ctx.stroke();
        }
      } else if (sid === 2) {
        ctx.beginPath();
        for (var zx = x0; zx < x1; zx += 18) {
          ctx.lineTo(zx, y1 - 12 + (Math.floor((zx - x0) / 18) % 2 ? 0 : -16));
        }
        ctx.stroke();
        ctx.beginPath();
        for (var zx2 = x0; zx2 < x1; zx2 += 18) {
          ctx.lineTo(zx2, y0 + 30 + (Math.floor((zx2 - x0) / 18) % 2 ? 16 : 0));
        }
        ctx.stroke();
      } else if (sid === 3) {
        for (var k4 = 0; k4 < 3; k4++) {
          ctx.beginPath();
          ctx.arc(x1 - 20, y1 - 16, 26 + k4 * 26, Math.PI * 0.9, Math.PI * 1.55);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    function eqNamedSet() {
      var cnt = [0, 0, 0, 0], deep = [0, 0, 0, 0];
      for (var i = 0; i < 6; i++) {
        var it = meta.eq[i];
        if (!it || it.r < 0 || !(it.v > 0)) continue;
        if (it.st === undefined || it.st === null || it.st < 0) continue;   // 老存档的装备没有套装归属
        var sid = it.st | 0;
        if (sid < 0 || sid >= EQ_SETS.length) continue;
        cnt[sid]++;
        if ((it.sl || 1) > deep[sid]) deep[sid] = it.sl || 1;
      }
      var out = { dmg: 0, pierce: 0, hp: 0, guard: 0, rate: 0, ultneed: 0, ultdur: 0, spread: 0, list: [] };
      for (var s = 0; s < EQ_SETS.length; s++) {
        if (cnt[s] < 3) continue;
        var def = EQ_SETS[s];
        var boost = 1 + (deep[s] - 1) * 0.05;
        var eff = cnt[s] >= 6 ? def.e6 : (cnt[s] >= 5 ? def.e5 : def.e3);
        for (var k in eff) {
          if (!eff.hasOwnProperty(k)) continue;
          var val = eff[k];
          if (k === 'spread') val = Math.max(1, Math.round(val * boost));
          else val = val * boost;
          out[k] = (out[k] || 0) + val;
        }
        out.list.push({ id: s, n: cnt[s], lv: deep[s], boost: boost, eff: eff });
      }
      return out;
    }
    // 套装拆成「数值 / 机制」两段：装备页那条要分行画，一行塞不下就全糊成一团
    function eqSetParts(item) {
      var def = EQ_SETS[item.id];
      var num = [], mech = '';
      if (item.n >= 6) {
        var e6 = def.e6;
        if (e6.dmg) num.push('攻击 +' + Math.round(e6.dmg * item.boost * 100) + '%');
        if (e6.pierce) num.push('穿透 +' + Math.max(1, Math.round(e6.pierce * item.boost)));
        if (e6.hp) num.push('血量 +' + Math.round(e6.hp * item.boost * 100) + '%');
        if (e6.ultneed) num.push('大招 −' + Math.round(e6.ultneed * item.boost * 100) + '%');
        if (e6.rate) num.push('射速 +' + Math.round(e6.rate * item.boost * 100) + '%');
        mech = def.d6;
      } else if (item.n >= 5) {
        mech = def.d5;
      } else {
        var e3 = def.e3;
        if (e3.dmg) num.push('攻击 +' + Math.round(e3.dmg * item.boost * 100) + '%');
        if (e3.hp) num.push('血量 +' + Math.round(e3.hp * item.boost * 100) + '%');
        if (e3.ultneed) num.push('大招 −' + Math.round(e3.ultneed * item.boost * 100) + '%');
        if (e3.rate) num.push('射速 +' + Math.round(e3.rate * item.boost * 100) + '%');
      }
      return { num: num.join(' · '), mech: mech };
    }
    // 一套的实际数值文案（已乘上「掉落深度」的加成）；5 件是纯机制，文案单独取
    function eqSetDesc(item) {
      var pt = eqSetParts(item);
      if (!pt.num) return pt.mech;
      if (!pt.mech) return pt.num;
      return pt.num + ' · ' + pt.mech;
    }
    function eqSetBonus() {
      var cnt = [0, 0, 0, 0];
      for (var i = 0; i < EQ_SLOTS.length; i++) {
        var e = meta.eq[i];
        if (e && e.r >= 0 && e.v > 0) cnt[e.r]++;
      }
      var best = -1, bestN = 0;
      for (var r = 0; r < 4; r++) if (cnt[r] > bestN) { bestN = cnt[r]; best = r; }
      if (bestN < 3) return { n: bestN, rar: best, add: 0, mul: 1 };
      var add = (bestN >= 6 ? 0.15 : (bestN >= 5 ? 0.09 : 0.04)) + best * 0.03;
      return { n: bestN, rar: best, add: add, mul: 1 + add };
    }
    // 分解一件背包装备，换回核心（越难洗出来的越值钱）
    function scrapValue(it) {
      return Math.round((([15, 45, 110, 220][Math.max(0, it.r)] + (it.lv || 0) * 8)) * (it.q || 1));
    }
    function scrapBag(k) {
      var it = meta.bag[k];
      if (!it) return -1;
      var gain = scrapValue(it);
      meta.cores += gain;
      meta.bag.splice(k, 1);
      saveMeta();
      sfx('kill', 0.8);
      return gain;
    }
    /* 一键最优：每个部位都挑「背包里 + 身上」最强的那个穿上，剩下的回背包，
       塞不下的自动分解。省得玩家一格格比数字*/
    function bestDress() {
      var pools = [[], [], [], [], [], []];
      for (var i = 0; i < 6; i++) {
        var cur = meta.eq[i];
        if (cur && cur.r >= 0 && cur.v > 0) pools[i].push({ v: cur.v, r: cur.r, lv: cur.lv || 0, ak: cur.ak, st: cur.st, sl: cur.sl, q: cur.q, dn: cur.dn, from: 'eq' });
      }
      for (var b = 0; b < meta.bag.length; b++) {
        var it = meta.bag[b];
        if (it) pools[it.slot].push({ v: it.v, r: it.r, lv: it.lv || 0, ak: it.ak, st: it.st, sl: it.sl, q: it.q, dn: it.dn, from: 'bag' });
      }
      var changed = 0, scraped = 0;
      var keepBag = [];
      for (var s = 0; s < 6; s++) {
        if (!pools[s].length) { meta.eq[s] = { v: 0, r: -1, lv: 0 }; continue; }
        // 按实际数值排序（相同数值时优先「已经在身上的」，少动）
        var bestIdx = 0, bestVal = -1;
        for (var p = 0; p < pools[s].length; p++) {
          var val = eqOne(s, pools[s][p]);
          if (val > bestVal + 1e-6) { bestVal = val; bestIdx = p; }
        }
        var pick = pools[s].splice(bestIdx, 1)[0];
        var curE = meta.eq[s];
        if (!curE || curE.v !== pick.v || curE.r !== pick.r || (curE.lv || 0) !== pick.lv) changed++;
        meta.eq[s] = eqCopy(pick);
        for (var q = 0; q < pools[s].length; q++) keepBag.push(eqCopy({ slot: s, v: pools[s][q].v, r: pools[s][q].r, lv: pools[s][q].lv, ak: pools[s][q].ak, st: pools[s][q].st, sl: pools[s][q].sl, q: pools[s][q].q, dn: pools[s][q].dn }));
      }
      // 剩下的回背包，超出的直接折核心
      if (keepBag.length > BAG_MAX) {
        for (var sc = keepBag.length - 1; sc >= BAG_MAX; sc--) {
          scraped += scrapValue(keepBag[sc]);
          meta.cores += scrapValue(keepBag[sc]);
        }
        keepBag = keepBag.slice(0, BAG_MAX);
      }
      meta.bag = keepBag;
      saveMeta();
      sfx('kill', 1);
      return { changed: changed, scraped: scraped };
    }

    // 装备词条实际数值（0 表示没这个加成）
    function eqVal(stat) {
      var total = 0;
      for (var i = 0; i < EQ_SLOTS.length; i++) {
        var s = EQ_SLOTS[i];
        if (s.stat !== stat) continue;
        var e = meta.eq[i];
        if (!e || e.r < 0 || e.v <= 0) continue;
        var mul = EQ_RAR[e.r].mul * eqLvMul(i) * (e.q || 1);
        var frac = (s.lo + (s.hi - s.lo) * e.v) / (s.unit === 'pct' ? 1 : 1);
        total += frac * mul;
      }
      // 套装共鸣：整身同品质越多，全部属性再吃一次统一的加成
      // 只保留三位小数：取整太粗暴会把「满级刚好 2 倍」这类比例算歪
      return Math.round(total * eqSetBonus().mul * 1000) / 1000;
    }
    function eqPct(stat) { return eqVal(stat); }       // 百分比类，直接当 0.12 用
    // 洗一次装备：品质不变，只把数值往这一档的上限抬。
    // 白件洗到顶也还是白件的顶（普通 0~42% 满值），想换品质只能靠掉落——
    // 不能出现「一件白件洗两下变传说」这种跳档。
    function rollEqResult(curR) {
      var r = Math.max(0, Math.min(EQ_RAR.length - 1, curR | 0));
      var v = rqV(r);
      return { v: clamp(v, 0, 1), r: r, ak: r >= 1 ? (Math.random() < 0.5 ? 0 : 1) : null };
    }
    // 洗练成本 = 该部位品质的基础价 + 每多锁一格附加费。
    // 锁得多，能重掷的格子就越少，但「保住好东西」的代价也越贵 —— 不能白送保护。
    var EQ_LOCK_COST = 60;
    function eqLockCount(exceptI) {
      var n = 0;
      for (var k = 0; k < 6; k++) if (meta.eqLock[k] && k !== exceptI) n++;
      return n;
    }
    function eqCostOf(i) {
      var e = meta.eq[i];
      return EQ_RAR[Math.max(0, e.r)].cost + eqLockCount(i) * EQ_LOCK_COST;
    }
    // 洗练 = 扣核心 + 生成一张「待裁决」的候选，不直接覆盖原属性
    // 返回 -2 = 该部位已锁定；-1 = 核心不够；>=0 = 候选品质
    function rerollEq(i) {
      if (meta.eqLock[i]) return -2;
      var cost = eqCostOf(i);
      if (meta.cores < cost) return -1;
      meta.cores -= cost;
      eqPending[i] = rollEqResult((meta.eq[i] && meta.eq[i].r >= 0) ? meta.eq[i].r : 0);
      saveMeta();
      sfx('hit', 0.85);
      return eqPending[i].r;
    }
    function acceptEq(i) {
      if (!eqPending[i]) return;
      // 采用新属性时保住等级：洗练洗的是「词条 + 特性」，不是把这件装备退回 Lv0
      // 套装归属也保住；原本没套装的，洗到稀有以上就给它配一套（洗练也能洗出套装）
      var cur = meta.eq[i] || {};
      var keepSt = (cur.st !== undefined && cur.st !== null && cur.st >= 0) ? cur.st
        : (eqPending[i].r >= 1 ? Math.floor(Math.random() * EQ_SETS.length) : -1);
      meta.eq[i] = { v: eqPending[i].v, r: eqPending[i].r, lv: eqLvOf(i), ak: eqPending[i].ak,
        st: keepSt, sl: cur.sl || (meta.bestStage || 1),
        q: cur.q || 1, dn: cur.dn || 0 };   // 洗词条不改「这件是从副本刷的」
      eqPending[i] = null;
      saveMeta();
      sfx('kill', 0.9);
    }
    function keepEq(i) {
      if (!eqPending[i]) return;
      eqPending[i] = null;
      saveMeta();
      sfx('hit', 0.75);
    }
    function toggleEqLock(i) {
      meta.eqLock[i] = meta.eqLock[i] ? 0 : 1;
      if (meta.eqLock[i]) eqPending[i] = null;   // 锁上就把还没裁决的候选丢掉
      saveMeta();
      sfx('hit', 0.85);
    }

    /* ---------------- 副本：装备副本 ----------------
     * 主线是「往前推」，副本是「回头刷」：
     *  · 装备副本：通关第 N 关就解锁第 N 层，掉的是同一部位、同一关底的装备，
     *    但属性 ×1.25、特性也 ×1.25，品质保底稀有 —— 所以它不只是数字好看，
     *    25% 上去之后同一件炮口就是能把怪打穿一截。
     * ---------------------------------------------------------- */
    var DUNGEON_MUL = 1.25;         // 装备副本的综合强度倍率（属性与特性一起吃）
    // 装备副本只做四个大关，全部通关第 5 / 10 / 15 / 20 关各开一个，串成一条系列。
    // 不用 20 层的原因：一层一关等于把主线重打一遍，玩家记不住也没必要；四个节点刚好够「越往后越值得刷」。
    var DG_EQ_TIERS = [5, 10, 15, 20];
    var DG_EQ_N = DG_EQ_TIERS.length;
    // 副本的难度：怪的血量按同关卡 ×2。奖励没跟着翻倍 —— 这是「用操作换效率」，不是白送
    var DG_DIFF = 2;
    // 第 n 关通过了吗：bestStage 语义是「下一次该打的那关」，所以 > n 就是已通；
    // 最后一关封顶后 bestStage 停在 20，额外用 clearMax 记一次
    function stageCleared(n) { return (meta.bestStage || 1) > n || (meta.clearMax || 0) >= n; }
    // 已经通关几关：bestStage 到顶之后靠 clearMax 补上第 20 关
    function clearedStages() {
      return Math.max(0, Math.min(MAX_STAGE,
        Math.max(meta.clearMax || 0, (meta.bestStage || 1) - 1)));
    }

    /* ---------------- 通关星级 ----------------
     * 一星 = 打通；二星、三星要看这一局打得多干净（得分）。
     * 门槛按「用中配机器人实测的通关分」定的：第 1 关二星 4.2 万 / 三星 6.8 万，
     * 每深一关抬 1800 / 2400，所以越往后三星越难，光苟住是拿不到的。
     * ------------------------------------------ */
    function star2Score(n) { return 42000 + Math.max(0, n - 1) * 1800; }
    function star3Score(n) { return 68000 + Math.max(0, n - 1) * 2400; }
    function starsFor(n, sc) {
      if (!n || !stageCleared(n)) return 0;
      var s = 1;
      if (sc >= star2Score(n)) s = 2;
      if (sc >= star3Score(n)) s = 3;
      return s;
    }
    function stageStars(n) { return (meta.stars && meta.stars[n]) || 0; }
    // 章节：每 5 关一章，4 章。星星够门槛才能领，门槛按「必须多数关卡三星」抬
    var CHAP_SPAN = 5, CHAP_N = 4;
    var CHAP_TIERS = [
      { st: 10, core: 300, tick: 2, frag: 0 },     // 10/15 星
      { st: 12, core: 500, tick: 3, frag: 60 },    // 12/15
      { st: 15, core: 800, tick: 5, frag: 150 }    // 15/15 全三星
    ];
    function chapOfStage(n) { return Math.floor((n - 1) / CHAP_SPAN) + 1; }
    function chapStars(c) {
      var n0 = (c - 1) * CHAP_SPAN + 1, sum = 0;
      for (var i = 0; i < CHAP_SPAN; i++) sum += stageStars(Math.min(MAX_STAGE, n0 + i));
      return sum;
    }
    function chapMaxStars(c) { return CHAP_SPAN * 3; }
    function chapClaimed(c, tier) {
      var a = meta.chap && meta.chap[c];
      return !!(a && a['t' + tier]);
    }
    // 该章下一个能领的档位（0 起）；都不能领就返回 -1
    function chapNextTier(c) {
      var st = chapStars(c);
      for (var i = 0; i < CHAP_TIERS.length; i++) {
        if (st >= CHAP_TIERS[i].st && !chapClaimed(c, i + 1)) return i;
      }
      return -1;
    }
    function chapClaim(c) {
      var ti = chapNextTier(c);
      if (ti < 0) return -1;
      var t = CHAP_TIERS[ti];
      if (!meta.chap) meta.chap = {};
      if (!meta.chap[c]) meta.chap[c] = {};
      meta.chap[c]['t' + (ti + 1)] = 1;
      meta.cores += t.core * c;
      meta.gachaTick = (meta.gachaTick || 0) + t.tick;
      if (t.frag) meta.frag = (meta.frag || 0) + t.frag + (c - 1) * 40;
      saveMeta();
      sfx('kill', 1.1);
      return ti;
    }
    // 装备副本第 t 个（1..4）解锁条件 = 已通关 DG_EQ_TIERS[t-1] 那一关
    function dungeonEqOpen(t) {
      var no = DG_EQ_TIERS[t - 1];
      return no ? stageCleared(no) : false;
    }
    function dgEqTierNo(t) { return DG_EQ_TIERS[Math.max(0, Math.min(DG_EQ_N - 1, (t || 1) - 1))]; }
    // 解锁是单调的：四个大关依次开放，数一下已开的个数就行
    function dgEqMaxOpen() {
      var n = 0;
      for (var i = 0; i < DG_EQ_N; i++) if (dungeonEqOpen(i + 1)) n = i + 1;
      return n;
    }
    // 有没有「刚解锁、玩家还没看过」的副本内容：主页和副本 tab 上的红点靠它
    function dgNews() {
      var eqN = dgEqMaxOpen();
      return {
        eq: eqN > (meta.dgSeenEq || 0),
        eqMax: eqN,
        eqNext: eqN < DG_EQ_N ? DG_EQ_TIERS[eqN] : 0
      };
    }
    // 玩家进过副本页就把「已见」推到当前进度，红点消失
    function dgMarkSeen() {
      meta.dgSeenEq = Math.max(meta.dgSeenEq || 0, dgEqMaxOpen());
      saveMeta();
    }

    /* ---------------- 星海招募（抽奖 / 碎片 / 典藏舰） ----------------
     * 主线与副本管「这个月能变强多少」，招募管「攒到最后能换到什么」。
     * 票：每通关一关 +5，每日任务 +5；保底：每 10 抽必得 5 碎片。
     * 碎片通用：100 换任一一艘典藏舰，300 换超典藏。
     * ---------------------------------------------------------- */
    var PULL_TICK_PER_STAGE = 5;
    var PULL_TICK_DAILY = 5;
    var PITY_EVERY = 10;
    var PITY_FRAG = 5;
    var FRAG_ODDS = 0.35;          // 单抽直接出 1 碎片
    function superShips() {
      var out = [];
      for (var i = 0; i < SHIPS.length; i++) if (SHIPS[i].frag) out.push(i);
      return out;
    }
    function todayKey() {
      var d = new Date();
      return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }
    // 每日任务：每天第一次进游戏给 5 抽（跨天自动刷新，不靠弹窗催玩家）
    function ensureDaily() {
      var k = todayKey();
      if (meta.dailyDay === k) return 0;
      meta.dailyDay = k;
      meta.gachaTick = (meta.gachaTick || 0) + PULL_TICK_DAILY;
      saveMeta();
      return PULL_TICK_DAILY;
    }
    function pullOnce() {
      if ((meta.gachaTick || 0) <= 0) return null;
      meta.gachaTick--;
      meta.pullTotal = (meta.pullTotal || 0) + 1;
      meta.pity = (meta.pity || 0) + 1;
      var res = { frag: 0, cores: 0, pity: false, card: false };
      // 累计每满 50 抽「可以领」一张典藏体验卡；不发给人之前不计时
      if (meta.pullTotal % TRIAL_EVERY === 0) {
        meta.trialCard = (meta.trialCard || 0) + 1;
        res.card = true;
      }
      if (meta.pity >= PITY_EVERY) {
        meta.pity = 0;
        res.frag = PITY_FRAG;
        res.pity = true;
      } else if (Math.random() < FRAG_ODDS) {
        res.frag = 1;
      } else {
        res.cores = 40 + Math.floor(Math.random() * 60);
      }
      meta.frag = (meta.frag || 0) + res.frag;
      meta.cores += res.cores;
      taskBump('pull');
      return res;
    }
    function pullMany(n) {
      var out = [], r = null;
      for (var i = 0; i < n; i++) {
        r = pullOnce();
        if (!r) break;
        out.push(r);
      }
      if (out.length) sfx('kill', 0.9);
      return out;
    }
    function unlockSuper(i) {
      var sb = SHIPS[i];
      if (!sb || !sb.frag) return -3;
      if (meta.ships.indexOf(i) >= 0) return -2;
      if ((meta.frag || 0) < sb.frag) return -1;
      meta.frag -= sb.frag;
      meta.ships.push(i);
      meta.ship = i;
      saveMeta();
      sfx('wave', 1.0);
      return i;
    }
    /* ---------------- 福利：每日 / 新手七天 / 典藏体验卡 ----------------
     * 三件事分开算：
     *  1) 每日奖励：一天一次，核心 + 招募券，点一下就到账（不弹窗、不催）。
     *  2) 新手七天：从注册当天算第 1 天，第 N 天的奖励要在 N 天后才能领，
     *     七天之后整块变灰，不会永远挂在主页上占位置。
     *  3) 典藏体验卡：累计每满 50 抽发一张，卡不限期；
     *     用了才挑一艘「普通典藏」（星穹 / 永潮）体验 2 小时，到点自动退出、不能再用。
     * ------------------------------------------------------------ */
    var DAILY_CORE = 150, DAILY_TICK = 3;
    var TRIAL_EVERY = 50;                 // 每 50 抽一张体验卡
    var TRIAL_MS = 2 * 60 * 60 * 1000;    // 体验时长 2 小时
    var NEWBIE = [
      { core: 200, tick: 2, frag: 0, card: 1, tag: '启航' },
      { core: 260, tick: 1, frag: 0, card: 0, tag: '补给' },
      { core: 340, tick: 3, frag: 0, card: 1, tag: '试驾' },
      { core: 400, tick: 0, frag: 20, card: 0, tag: '碎片' },
      { core: 480, tick: 3, frag: 0, card: 1, tag: '护航' },
      { core: 600, tick: 2, frag: 20, card: 0, tag: '深潜' },
      { core: 900, tick: 6, frag: 45, card: 0, tag: '厚礼' }
    ];
    function dayKeyOf(d) { return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
    function dayStart(k) {
      var p = String(k).split('-');
      return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10)).getTime();
    }
    // 今天能领到第几天：注册当天 = 第 1 天，跨一天解锁一格，最多 7
    function newbieDayNo() {
      var base = dayStart(meta.joined || todayKey());
      var d = Math.floor((dayStart(todayKey()) - base) / 86400000) + 1;
      return Math.max(1, Math.min(NEWBIE.length, d));
    }
    function dailyReady() { return meta.dailyClaim !== todayKey(); }
    function claimDaily() {
      if (!dailyReady()) return false;
      meta.dailyClaim = todayKey();
      meta.cores += DAILY_CORE;
      meta.gachaTick = (meta.gachaTick || 0) + DAILY_TICK;
      saveMeta();
      return true;
    }
    function newbieReady(n) {
      return n >= 1 && n <= newbieDayNo() && !(meta.ndClaimed && meta.ndClaimed[n]);
    }
    function newbieLeft() {
      var left = 0;
      for (var i = 1; i <= NEWBIE.length; i++) if (newbieReady(i)) left++;
      return left;
    }
    function claimNewbie(n) {
      if (!newbieReady(n)) return false;
      var rw = NEWBIE[n - 1];
      meta.ndClaimed[n] = 1;
      meta.cores += rw.core;
      if (rw.tick) meta.gachaTick = (meta.gachaTick || 0) + rw.tick;
      if (rw.frag) meta.frag = (meta.frag || 0) + rw.frag;
      if (rw.card) meta.trialCard = (meta.trialCard || 0) + rw.card;   // 新手给的体验卡也进「待领取」
      saveMeta();
      return true;
    }
    function trialRemain() {
      if (meta.trialShip < 0 || !meta.trialEnd) return 0;
      return Math.max(0, meta.trialEnd - Date.now());
    }
    function trialOnShip(i) {
      return meta.trialShip === i && trialRemain() > 0;
    }
    // 船能不能用：永久拥有，或正在体验期内
    function shipOwned(i) {
      return meta.ships.indexOf(i) >= 0 || trialOnShip(i);
    }
    function trialCheck() {
      if (meta.trialShip < 0) return false;
      if (trialRemain() > 0) return false;
      if (meta.ship === meta.trialShip) meta.ship = meta.ships[0] || 0;
      meta.trialShip = -1;
      meta.trialEnd = 0;
      saveMeta();
      return true;
    }
    function startTrial(idx) {
      if (idx !== 5 && idx !== 6) return -2;                   // 只给两艘普通典藏
      if (meta.ships.indexOf(idx) >= 0) return -3;             // 已经永久拥有，不必浪费
      if (!(meta.trialCard > 0)) return -1;                    // 没有卡
      if (meta.trialShip === idx && trialRemain() > 0) return -4;
      meta.trialCard--;
      meta.trialShip = idx;
      meta.trialEnd = Date.now() + TRIAL_MS;
      meta.ship = idx;
      saveMeta();
      return idx;
    }
    function trialNextIn() {
      var n = (meta.pullTotal || 0) % TRIAL_EVERY;
      return TRIAL_EVERY - n;
    }

    /* ---------------- 关卡掉落 ----------------
     * 通关爆装备：这是「刷图有产出」的闭环。关卡越深，史诗/传说权重越高，
     * 所以推得越远，掉下来的底子越好；品质只能靠掉落，洗练只负责把数值抬到这一档的顶。
     * opt：副本用。mul = 综合强度倍率（属性与特性一起乘），minR = 品质保底，
     * tier = 记录「这件是从第几层刷出来的」，界面上要能看出来源。
     * ---------------------------------------------------------- */
    function rollDrop(stageNo, opt) {
      var st = stageNo || 1;
      var dg = opt || null;
      var dq = dg && dg.mul ? dg.mul : 1;
      // 越往后的关：高品质权重一起抬，而且掉下来的装备自带等级，捡到就是能用的
      var boost = Math.min(0.42, (st - 1) * 0.035);
      var p3 = 0.015 + boost * 0.55;         // 传说
      var p2 = 0.10 + boost * 0.85;          // 史诗
      var p1 = 0.30 + boost * 0.20;          // 稀有
      var p0 = Math.max(0.06, 1 - p1 - p2 - p3);
      var roll = Math.random();
      var rq = roll < p0 ? 0 : (roll < p0 + p1 ? 1 : (roll < p0 + p1 + p2 ? 2 : 3));
      var v = rqV(rq);   // 数值跟着品质走自己的区间，紫件再差也压过蓝件
      // 副本件的强度全部来自 q（×1.25），品质与数值分布与主线完全一致，
      // 这样「综合强 25%」是可核算的，不会因为保底叠成 1.5 倍
      var slot = Math.floor(Math.random() * 6);
      var lv0 = Math.min(5, Math.floor(Math.max(0, st - 1) / 4));
      return { slot: slot, v: clamp(v, 0.06, 1), r: rq, lv: lv0,
        st: rq >= 1 ? Math.floor(Math.random() * EQ_SETS.length) : -1,
        sl: st,
        ak: rq >= 1 ? Math.floor(Math.random() * EQ_AFFIX[slot].length) : null,
        q: dq, dn: (dg && dg.tier) || 0 };
    }
    // 装备副本掉落：属性与特性一起 ×1.25。
    // 刻意不额外抬品质和数值——「综合实力 ≈ 同关的 1.25 倍」才是设计口径，
    // 再叠保底就会变成 1.5 倍以上，直接把主线掉落变成废品
    function rollDungeonDrop(tier) {
      return rollDrop(tier, { mul: DUNGEON_MUL, tier: tier });
    }
    // 进背包；背包满了就自动分解成核心，不让玩家觉得白打
    function grantDrop(it) {
      if (meta.bag.length >= BAG_MAX) {
        meta.cores += 6 + it.r * 4;
        saveMeta();
        return false;
      }
      meta.bag.push(it);
      saveMeta();
      return true;
    }
    // 点背包格 = 直接穿上；换下来的旧装备（连同它升过的级）回到这一格
    function equipFromBag(k) {
      var it = meta.bag[k];
      if (!it) return -1;
      var slot = it.slot;
      var old = meta.eq[slot];
      var had = old && old.r >= 0 && old.v > 0;
      meta.eq[slot] = eqCopy(it);
      eqPending[slot] = null;
      if (had) meta.bag[k] = eqCopy({ slot: slot, v: old.v, r: old.r, lv: old.lv || 0, ak: old.ak, st: old.st, sl: old.sl, q: old.q, dn: old.dn });
      else meta.bag.splice(k, 1);
      saveMeta();
      sfx('hit', 0.95);
      return slot;
    }
    var eqPending = [null, null, null, null, null, null];   // 洗出来但还没裁决的新属性
    var meta = loadMeta();
    if (!meta.joined) { meta.joined = todayKey(); saveMeta(); }
    ensureDaily();          // 每日任务：每天第一次进来就补 5 抽

    function loadMeta() {
      var empty = {
        cores: 0, tech: { gun: 0, cd: 0, hull: 0, mag: 0, cap: 0 }, gear: 0,
        ships: [0], ship: 0, bestStage: 1, clearMax: 0, eq: blankEq(), eqLock: blankLocks(),
        core: 0, bestEndless: 0, stageWin: {},
        shipLv: blankShipLv(), bag: [],
        gachaTick: 0, frag: 0, pity: 0, dailyDay: '',
        // 福利系统：每日领取、新手七天、典藏体验卡
        dailyClaim: '', joined: '', pullTotal: 0,
        trialCard: 0, trialShip: -1, trialEnd: 0, ndClaimed: {},
        dgSeenEq: 0,     // 玩家已经「看过」的副本进度（主页红点用）
        task: { claimed: {}, n: {} },   // 任务：已领标记 + 各类计数
        stars: {},                     // 每关拿到的最高星数（1..3）
        first: {},                     // 首通奖励是否已发
        chap: {}                       // 章节奖励：{ 章号: { t1:1, t2:1 } }
      };
      try {
        var raw = storage.get(META_KEY);
        if (!raw) return empty;
        var m = JSON.parse(raw);
        if (!m || !m.tech) return empty;
        // 旧存档没有 ships 字段：默认送第一艘，不能因为加系统把老玩家的存档读废
        var ships = [0];
        if (m.ships && m.ships.length) {
          for (var si = 0; si < m.ships.length; si++) {
            var sid = m.ships[si];
            if (typeof sid === 'number' && sid >= 0 && sid < SHIPS.length) ships.push(sid);
          }
        }
        ships[0] = 0;
        var uniq = [];
        for (var ui = 0; ui < ships.length; ui++) {
          if (uniq.indexOf(ships[ui]) < 0) uniq.push(ships[ui]);
        }
        var cur = (m.ship !== undefined && uniq.indexOf(m.ship) >= 0) ? m.ship : 0;
        // 装备：旧存档没有 eq，按空槽读，不能把老存档读废
        var eq = blankEq();
        if (m.eq && m.eq.length) {
          for (var ei = 0; ei < 6 && ei < m.eq.length; ei++) {
            var slot = m.eq[ei] || {};
            var v = typeof slot.v === 'number' ? clamp(slot.v, 0, 1) : 0;
            var rr = typeof slot.r === 'number' ? Math.max(-1, Math.min(3, Math.floor(slot.r))) : -1;
            v = rqClampV(v, rr);
            // 等级 / 词缀 / 套装 / 副本强化 全都要读回来，否则重启一次装备就缩水
            eq[ei] = eqCopy({
              v: v, r: rr,
              lv: Math.max(0, Math.min(EQ_MAX_LV, Math.floor(slot.lv || 0))),
              ak: typeof slot.ak === 'number' ? slot.ak : null,
              st: typeof slot.st === 'number' ? slot.st : null,
              sl: Math.max(1, Math.floor(slot.sl || 1)),
              q: typeof slot.q === 'number' && slot.q > 0 ? slot.q : 1,
              dn: Math.max(0, Math.floor(slot.dn || 0))
            });
          }
        }
        var winMap = m.stageWin && typeof m.stageWin === 'object' ? m.stageWin : {};
        // 锁定：旧存档没有，按全未锁定读
        var eqLock = blankLocks();
        if (m.eqLock && m.eqLock.length) {
          for (var lk = 0; lk < 6 && lk < m.eqLock.length; lk++) eqLock[lk] = m.eqLock[lk] ? 1 : 0;
        }
        // 战机强化等级：旧存档没有，全按 0 级读
        var shipLv = blankShipLv();
        if (m.shipLv && m.shipLv.length) {
          for (var sl2 = 0; sl2 < SHIPS.length && sl2 < m.shipLv.length; sl2++) {
            shipLv[sl2] = Math.max(0, Math.min(SHIP_MAX_LV, Math.floor(m.shipLv[sl2] || 0)));
          }
        }
        // 背包：旧存档没有，读成空包；非法条目直接丢掉，别把界面画崩
        var bag = [];
        if (m.bag && m.bag.length) {
          for (var bi2 = 0; bi2 < m.bag.length && bag.length < BAG_MAX; bi2++) {
            var it = m.bag[bi2] || {};
            var bs = Math.floor(it.slot);
            if (!(bs >= 0 && bs < 6)) continue;
            var bv = typeof it.v === 'number' ? clamp(it.v, 0, 1) : 0;
            var br = typeof it.r === 'number' ? Math.max(0, Math.min(3, Math.floor(it.r))) : 0;
            bv = rqClampV(bv, br);
            if (bv <= 0) continue;
            var bc = eqCopy({
              v: bv, r: br,
              lv: Math.max(0, Math.min(EQ_MAX_LV, Math.floor(it.lv || 0))),
              ak: typeof it.ak === 'number' ? it.ak : null,
              st: typeof it.st === 'number' ? it.st : null,
              sl: Math.max(1, Math.floor(it.sl || 1)),
              q: typeof it.q === 'number' && it.q > 0 ? it.q : 1,
              dn: Math.max(0, Math.floor(it.dn || 0))
            });
            bc.slot = bs;
            bag.push(bc);
          }
        }
        return {
          cores: m.cores || 0,
          tech: {
            gun: Math.min(5, m.tech.gun || 0), cd: Math.min(5, m.tech.cd || 0),
            hull: Math.min(2, m.tech.hull || 0), mag: Math.min(5, m.tech.mag || 0),
            cap: Math.min(5, m.tech.cap || 0)
          },
          gear: Math.min(3, m.gear || 0),
          ships: uniq,
          ship: cur,
          bestStage: Math.max(1, Math.min(MAX_STAGE, m.bestStage || 1)),
          // 已通关的最高关：bestStage 到 20 就封顶了，「第 20 关通关」记不到里面，
          // 没有这个字段的话第 20 关的副本永远解不开
          clearMax: Math.max(0, Math.min(MAX_STAGE, m.clearMax || ((m.bestStage || 1) - 1))),
          eq: eq,
          eqLock: eqLock,
          core: Math.max(0, Math.min(CORE_SKINS.length - 1, m.core || 0)),
          bestEndless: Math.max(0, m.bestEndless || 0),
          stageWin: winMap,
          shipLv: shipLv,
          bag: bag,
          gachaTick: Math.max(0, Math.floor(m.gachaTick || 0)),
          frag: Math.max(0, Math.floor(m.frag || 0)),
          pity: Math.max(0, Math.min(PITY_EVERY - 1, Math.floor(m.pity || 0))),
          dailyDay: typeof m.dailyDay === 'string' ? m.dailyDay : '',
          dgSeenEq: Math.max(0, Math.min(DG_EQ_N, Math.floor(m.dgSeenEq || 0))),
          task: {
            claimed: (m.task && m.task.claimed) || {},
            n: (m.task && m.task.n) || {},
            // 副本「打过的最高一档」：老存档没有，按 0 补
            dgm: {
              eq: Math.max(0, Math.min(DG_EQ_N, Math.floor((m.task && m.task.dgm && m.task.dgm.eq) || 0)))
            }
          },
          stars: (m.stars && typeof m.stars === 'object') ? m.stars : {},
          first: (m.first && typeof m.first === 'object') ? m.first : {},
          chap: (m.chap && typeof m.chap === 'object') ? m.chap : {},
          // 福利：老存档没有这几个字段，按「今天刚注册」补，不能把存档读废
          dailyClaim: typeof m.dailyClaim === 'string' ? m.dailyClaim : '',
          joined: typeof m.joined === 'string' && m.joined ? m.joined : todayKey(),
          pullTotal: Math.max(0, Math.floor(m.pullTotal || 0)),
          trialCard: Math.max(0, Math.floor(m.trialCard || 0)),
          trialShip: (m.trialShip === 5 || m.trialShip === 6) ? m.trialShip : -1,
          trialEnd: Math.max(0, Math.floor(m.trialEnd || 0)),
          ndClaimed: (m.ndClaimed && typeof m.ndClaimed === 'object') ? m.ndClaimed : {}
        };
      } catch (e) { return empty; }
    }
    function saveMeta() {
      try { storage.set(META_KEY, JSON.stringify(meta)); } catch (e) { }
    }

    /* ---------------- 任务系统 ----------------
     * 局外的引导手：主线、养成、支线副本都写成任务，
     * 每条一个「前往」直跳对应页面，条件够了点「领取」拿核心 + 招募券。
     * 进度两类：关卡直接读 meta.clearMax；养成/副本读 meta.task.n 里的累计计数。
     * ------------------------------------------ */
    var TASK_CATS = ['主线引导', '养成任务', '支线副本'];
    // 三条线各自是「一条一条放出来」的：前一条达成（或已领）之后，下一条才出现。
    // 主线一关一条（20 关就是 20 条），支线四档装备副本各一条，
    // 养成先铺「动手一次」，再接战机 / 装备两条等级线。
    function tskStageTitle(n) {
      if (n === 1) return '踏入无光带';
      if (n === 5) return '残骸里的铁壳';
      if (n === 10) return '抵达十关';
      if (n === 15) return '热泉秘境';
      if (n === MAX_STAGE) return '无光带尽头';
      return '主线第 ' + n + ' 关';
    }
    function tskStageDesc(n) {
      var d = '通关主线第 ' + n + ' 关';
      if (n === 5) d += ' · 会开装备副本';
      return d;
    }
    var TASKS = (function () {
      var list = [], n = 0;
      for (n = 1; n <= MAX_STAGE; n++) {
        var mile = (n % 5 === 0);
        list.push({
          id: 'm' + n, cat: 0, t: tskStageTitle(n), d: tskStageDesc(n),
          k: 'stage', need: n,
          core: 50 + n * 5 + (mile ? 90 : 0), tick: mile ? 2 : 1,
          go: 'stage', goSub: 0
        });
      }
      list = list.concat([
        { id: 'g1', cat: 1, t: '机体强化一次', d: '在「飞船」页强化当前机体 1 次', k: 'shipUp', need: 1, core: 80, tick: 1, go: 'ship', goSub: 0 },
        { id: 'g2', cat: 1, t: '装备强化一次', d: '在「装备」页强化任意一件装备 1 次', k: 'eqUp', need: 1, core: 90, tick: 1, go: 'equip', goSub: 0 },
        { id: 'g3', cat: 1, t: '星海招募一次', d: '在「商店」用 1 张招募券抽 1 次', k: 'pull', need: 1, core: 110, tick: 2, go: 'shop', goSub: 0 },
        { id: 'g5', cat: 1, t: '战机升到 Lv3', d: '把在用的那艘舰强化到 Lv3', k: 'shipLv', need: 3, core: 140, tick: 1, go: 'ship', goSub: 0 },
        { id: 'g6', cat: 1, t: '装备强化到 Lv3', d: '任意一件装备强化到 Lv3', k: 'eqLv', need: 3, core: 140, tick: 1, go: 'equip', goSub: 0 },
        { id: 'g8', cat: 1, t: '战机升到 Lv6', d: '把在用的那艘舰强化到 Lv6', k: 'shipLv', need: 6, core: 180, tick: 2, go: 'ship', goSub: 0 },
        { id: 'g9', cat: 1, t: '装备强化到 Lv6', d: '任意一件装备强化到 Lv6', k: 'eqLv', need: 6, core: 180, tick: 2, go: 'equip', goSub: 0 },
        { id: 'g11', cat: 1, t: '战机升到 Lv10', d: '把在用的那艘舰强化满 Lv10', k: 'shipLv', need: 10, core: 240, tick: 3, go: 'ship', goSub: 0 },
        { id: 'g12', cat: 1, t: '装备强化到 Lv10', d: '任意一件装备强化满 Lv10', k: 'eqLv', need: 10, core: 240, tick: 3, go: 'equip', goSub: 0 },
        { id: 's1', cat: 2, t: '装备副本 · 第 1 档', d: '通关装备副本第 1 档（第 5 关开）', k: 'dgEqMax', need: 1, core: 180, tick: 1, go: 'dungeon', dgKind: 'eq', dgTier: 1 },
        { id: 's3', cat: 2, t: '装备副本 · 第 2 档', d: '通关装备副本第 2 档（第 10 关开）', k: 'dgEqMax', need: 2, core: 230, tick: 2, go: 'dungeon', dgKind: 'eq', dgTier: 2 },
        { id: 's5', cat: 2, t: '装备副本 · 第 3 档', d: '通关装备副本第 3 档（第 15 关开）', k: 'dgEqMax', need: 3, core: 300, tick: 2, go: 'dungeon', dgKind: 'eq', dgTier: 3 },
        { id: 's7', cat: 2, t: '装备副本 · 第 4 档', d: '通关装备副本第 4 档（第 20 关开）', k: 'dgEqMax', need: 4, core: 380, tick: 3, go: 'dungeon', dgKind: 'eq', dgTier: 4 }
      ]);
      return list;
    })();
    function taskData() {
      if (!meta.task) meta.task = { claimed: {}, n: {} };
      if (!meta.task.claimed) meta.task.claimed = {};
      if (!meta.task.n) meta.task.n = {};
      if (!meta.task.dgm) meta.task.dgm = { eq: 0 };
      return meta.task;
    }
    // 副本记「打过的最高一档」，而不是累计次数——重复刷同一档不该顶掉后面的任务
    function taskDgMark(kind, tier) {
      if (kind !== 'eq') return;
      var d = taskData();
      d.dgm.eq = Math.max(d.dgm.eq || 0, tier | 0);
      saveMeta();
    }
    // 养成线的等级：战机取「在用那艘」、装备取最好的一件
    function taskShipLv() { return shipLvOf(meta.ship); }
    function taskEqLvMax() {
      var m = 0, n = (meta.eq && meta.eq.length) || 0;
      for (var i = 0; i < n; i++) m = Math.max(m, eqLvOf(i));
      return m;
    }
    function taskBump(k, n) {
      var d = taskData();
      d.n[k] = (d.n[k] || 0) + (n || 1);
      saveMeta();
    }
    function taskProg(t) {
      var have;
      if (t.k === 'stage') have = meta.clearMax || 0;
      else if (t.k === 'shipLv') have = taskShipLv();
      else if (t.k === 'eqLv') have = taskEqLvMax();
      else if (t.k === 'dgEqMax') have = taskData().dgm.eq || 0;
      else have = taskData().n[t.k] || 0;
      return Math.max(0, Math.min(t.need, have));
    }
    function taskDone(t) { return taskProg(t) >= t.need; }
    function taskClaimed(t) { return !!taskData().claimed[t.id]; }
    function taskClaim(t) {
      if (!t || !taskDone(t) || taskClaimed(t)) return false;
      taskData().claimed[t.id] = 1;
      meta.cores += t.core;
      meta.gachaTick = (meta.gachaTick || 0) + t.tick;
      saveMeta();
      sfx('kill', 1);
      homeToast = { t: 3.0, gain: t.core, txt: '「' + t.t + '」完成　招募券 +' + t.tick };
      return true;
    }
    function taskClaimableCount() {
      var n = 0;
      for (var i = 0; i < TASKS.length; i++) if (taskUnlocked(TASKS[i]) && taskDone(TASKS[i]) && !taskClaimed(TASKS[i])) n++;
      return n;
    }
    // 同一条线里的上一条
    function taskPrevOf(t) {
      var arr = [], idx = -1, i;
      for (i = 0; i < TASKS.length; i++) if (TASKS[i].cat === t.cat) arr.push(TASKS[i]);
      for (i = 0; i < arr.length; i++) if (arr[i].id === t.id) idx = i;
      return idx > 0 ? arr[idx - 1] : null;
    }
    // 循序渐进：上一条达成（打完）或已领，这一条才放出来
    function taskUnlocked(t) {
      var p = taskPrevOf(t);
      if (!p) return true;
      return taskClaimed(p) || taskDone(p);
    }
    function taskOpenCount(cat) {
      var n = 0;
      for (var i = 0; i < TASKS.length; i++) if (TASKS[i].cat === cat && taskUnlocked(TASKS[i])) n++;
      return n;
    }
    // 点「前往」：直接落到对应页面；副本任务还要把副本页选中到对的那一档
    function taskGoTo(t) {
      if (!t) return;
      if (t.go === 'dungeon') {
        homeTab = 'stage'; stageTab = 3;
        dungeonPick = { kind: 'eq', tier: t.dgTier || 1 };
      } else {
        homeTab = t.go || 'fight';
        if (t.go === 'stage') stageTab = t.goSub || 0;
      }
      sfx('hit', 0.8);
    }
    function techCost(t) { return 40 + meta.tech[t.id] * 35; }

    // 每局结算换核心：分数折算 + 关卡保底。
    // 用 stage（第几关）而不是 prog()（累计波次）：后者到第 10 关就是 55-60，一局能拿上百核心。
    function earnCores() {
      var gained = Math.floor(score / 1200) + stage + 1;
      meta.cores += gained;
      saveMeta();
      return gained;
    }

    var orbPullMul = 1;      // 磁力科技 / 磁力锚会放大
    var lastCoreGain = 0;    // 本局结算拿到多少
    var lastClearBonus = 0;  // 通关额外奖励（只有赢了才有）
    var lastStageGain = 0;   // 刚过关拿了多少核心
    var lastStars = 0;       // 这一局评到几星（0 = 没过关）
    var lastFirstBonus = 0;  // 首通奖励给了多少核心
    var lastNewStar = false; // 这次是不是把星级纪录刷高了
    var lastDrops = [];      // 刚过关爆了哪些装备（结算页要显示）
    var dungeon = null;      // 本局是不是副本：{ kind:'eq', tier:n }
    var lastDungeonNote = '';// 结算页那行副本战报


    var level = 1;              // 现在代表「第几张卡」，不再是经验等级
    var pendingCards = 0;       // 待发的选卡次数
    var lv = { shard: 0, arc: 0, frost: 0, seek: 0, burst: 0, flame: 0, venom: 0, laser: 0, orbit: 0, gravity: 0, devour: 0, stasis: 0 };

    /* ---------------- 机体特性（每艘船自己的机制，不只是数值） ----------------
     * 五艘船如果只有伤害/射速的差别，换船就只是换一道数学题。这里给每艘一个
     * 「这套火力怎么用」的规则差：蓄力、标记、吸弹、处决、裂口。
     * ---------------------------------------------------------- */
    var shipTrait = '';        // 本局生效的特性 id
    var shipFxT = 0;           // 典藏舰机制的计时（吸星 / 潮涌 / 虚空）
    var tideT = 0;             // 深潜者·潮汐：连续多少秒没受伤
    var tideMul = 1;           // 潮汐带来的伤害乘数
    var mawKill = 0;           // 巨口·吞噬：已处决多少只
    var mawMul = 1;            // 吞噬累积的伤害乘数
    var rifts = [];            // 深渊·裂口
    var riftCd = 0;            // 下一次开裂口的倒计时
    var lampAbsorb = 0;        // 灯鲸·吸弹计数（渲染涟漪用）

    // 特性带来的伤害乘数（只在「第一层伤害」上乘，链式伤害不重复放大）
    function traitDmgMul() {
      if (shipTrait === 't_deep') return tideMul;
      if (shipTrait === 't_maw') return mawMul;
      return 1;
    }
    /* 典藏舰机制：吸星 / 潮涌。
       都是「一次性清场资源」，不给持续伤害加成——数值已经强 3 倍了，
       机制再持续叠伤害，难度就真的没有了 */
    /* ---------------- 典藏舰：超模口径 ----------------
     * 三台碎片兑换的船不是「换皮」，是真正压着常规船打：
     * 面板高一截、特性周期更短、大招吃 ultMul 之后整屏一发。
     * 超典藏「深渊意志」按「其余两台的三倍」来配。
     * ---------------------------------------------- */
    function shipNow() { return SHIPS[meta.ship] || SHIPS[0]; }
    // 局外「综合战力」：和开局写进 gDmg / gFire 的那套乘数同源，
    // 再把装备词条、套装、六部位属性、科技、机体等级里所有能提升战斗的项折算进来。
    function shipPowerOf(i) {
      var s = SHIPS[i] || SHIPS[0];
      var lv = shipLvOf(i);
      var af = eqAffixSum();
      var dmg = (1 + meta.tech.gun * 0.06 + eqPct('dmg')) * s.dmg * (1 + lv * 0.05);
      if (af.dmg) dmg *= (1 + af.dmg);
      var fire = Math.pow(0.96, meta.tech.cd) * Math.max(0.55, 1 - eqPct('rate')) / s.rate * (1 - lv * 0.012);
      if (af.rate) fire *= Math.max(0.5, 1 - af.rate);
      // 多弹 / 穿透 / 弹体 / 大招充能 / 挂件：不重复造一套面板，按实际战斗收益折算
      var shots = 1 + (af.spread || 0) + (af.pierce || 0) * 0.25;
      var cov = 1 + eqPct('bullet') * 0.30;
      var ult = 1 + eqPct('ult') * 0.20 + (af.ultneed || 0) * 0.25 + (af.ultdur || 0) * 0.05;
      var gearMul = meta.gear === 2 ? 1.35 : 1;
      var hull = (s.hull || 0) + Math.floor(lv / 3) + (meta.tech.hull || 0);
      var guardExtra = eqVal('guard') + (af.guard || 0) + (af.hp || 0) * 100;
      var energyExtra = (meta.tech.cap || 0) * 9 + eqVal('energy') + (af.energy || 0);
      var magnetExtra = (meta.tech.mag || 0) * 0.14 + (meta.gear === 3 ? 0.60 : 0);
      var gearExtra = meta.gear === 1 ? 80 : 0;
      var base = dmg / fire * 1000 * shots * cov * ult * gearMul;
      return Math.round(base + hull * 100 + guardExtra * 0.5
        + energyExtra * 0.6 + magnetExtra * 80 + gearExtra);
    }
    function fmtPower(n) {
      return String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }
    function shipCdOf() {
      var s = shipNow();
      if (s.traitCd) return s.traitCd;
      return shipTrait === 't_void' ? 8 : (shipTrait === 't_star' ? 12 : (shipTrait === 't_wave' ? 15 : 0));
    }
    // 全屏一发：整屏敌人统一吃伤害，boss 吃得更狠（否则大招只清小弟）
    function shipNova(dmg, col) {
      var ea = enemies.active.slice();
      var hit = 0;
      for (var i = 0; i < ea.length; i++) {
        var e = ea[i];
        if (!e || !e._active) continue;
        damageEnemy(e, dmg, e.x, e.y, true, 'ult');
        hit++;
      }
      // 找当前场上的 Boss 补一刀；bossAlive 只是状态位，不能当对象用
      for (var bi = 0; bi < ea.length; bi++) {
        var be = ea[bi];
        if (be && be._active && be.isBoss) {
          damageEnemy(be, dmg * 0.8, be.x, be.y, true, 'ult');
          break;
        }
      }
      for (var r2 = 0; r2 < 4; r2++) ring(player.x, player.y, 300 + r2 * 240, r2 % 2);
      burst(player.x, player.y, 40, 1, 2.0);
      shake = Math.max(shake, 16);
      popText(player.x, player.y - 170, hit ? ('全屏爆 ×' + hit) : '全屏爆', 1, 34);
      return hit;
    }
    function starAbsorb() {
      var eb = eBullets.active;
      var n = 0;
      for (var i = eb.length - 1; i >= 0; i--) {
        var b = eb[i];
        if (!b || !b._active) continue;
        burst(b.x, b.y, 3, 0, 0.5);
        eBullets.release(b);
        n++;
      }
      gainEnergy(2 + n * 3);
      chargeUlt(Math.min(20, 4 + n * 3));
      // 吸星不是只有光效：吸到多少，就按这个数量炸一发
      var shA = shipNow();
      if (n >= 3) shipNova((6 + n * 2.6) * (shA.novaMul || 1) * ultDmgMul, 'star');
      ring(player.x, player.y, 300, 1);
      popText(player.x, player.y - 150, n ? ('吸星 ×' + n) : '吸星充能', 1, 30);
      sfx('wave', 0.8);
    }
    function tideRing() {
      // 潮涌：以前这里只画光，不打人，等于「看着像大招、实际零伤害」。
      // 现在环弹是真子弹，带穿透，艘越好圈越大、弹越硬。
      var shT = shipNow();
      var mulT = shT.sumMul || 1;
      var cnt = mulT >= 4 ? 20 : (mulT >= 2 ? 16 : 12);
      var dm = CFG.bulletDmg * gDmg * 1.15 * ((shT.novaMul || 0) > 1 ? 1.5 : 1);
      for (var k = 0; k < cnt; k++) {
        var a = k * TAU / cnt;
        var b = bullets.acquire();
        b.x = player.x + Math.cos(a) * 18;
        b.y = player.y + Math.sin(a) * 18;
        // 环弹不能按满速飞：2500px/s 一帧挪 41px，会直接穿过小怪不判碰撞，
        // 一圈 16 发实际只有两发吃到伤害。降到 0.55 速、加粗半径，让它真能扫到人。
        b.vx = Math.cos(a) * CFG.bulletSpeed * 0.55;
        b.vy = Math.sin(a) * CFG.bulletSpeed * 0.55;
        b.r = 20;
        b.dmg = dm;
        b.ov = false;
        b.frz = false;
        b.homing = 0;
        b.seekAt = 0.35;
        b.gun = 'sumTide';
        b.big = false;
        b.pierceLeft = 2;
        b.elem = mainElem();
        b.sum = 0;
        b.t = 0;
        addBolt(player.x, player.y, player.x + Math.cos(a) * 460, player.y + Math.sin(a) * 460,
          'rgba(150,235,255,', 3.6, 12);
      }
      ring(player.x, player.y, 320, 0);
      sfx('fire', 0.9);
    }
    var stasisT = 0;       // 迟滞剩余时间（>0 时全场慢）
    var stasisCd = 0;      // 下一次迟滞的冷却
    // 环绕光刃片数：3 级 6 片、4 级 8 片、5 级 10 片护盾环。以前 4/5 级写的还是 6 片，
    // 等于「升到 4、5 级只有数值变化」，玩家看不出形态质变
    function orbitBladeCount(l) {
      return l >= 5 ? 10 : (l >= 4 ? 8 : (l >= 3 ? 6 : (l >= 2 ? 4 : 2)));
    }
    var stasisFlash = 0;   // 迟滞触发瞬间的全屏蓝闪（1 → 0 衰减）
    var laserT = 0;        // 激光计时
    var orbitA = 0;        // 环绕光刃角度
    var gravityPull = 0;   // 引力场半径（0 = 没开）
    var gImplT = 0;        // 引力中心引爆的计时（3 级起）
    var laserFx = 0;       // 激光视觉残留
    var laserAng = -Math.PI / 2;
    var laserAng2 = -Math.PI / 2, laserAng3 = -Math.PI / 2;
    var dvPopT = -9;       // 吞噬「+能量」飘字的节流时间戳

    // 升级选卡状态
    var cards = [];          // 当前三张卡
    var cardLock = 0;        // 刚弹出时的防误触时间
    var levelupT = 0;        // 弹卡后经过的时间（入场动画）
    var cardExit = 0;        // 选中后的收尾时间，放完白闪再切回战斗
    var pickFx = null;       // { i, t } 被选中的那张卡
    var skillToast = { t: 0, name: '', lv: 0, col: '', style: null, isNew: false };   // 选卡大横幅
    var pickFlashT = 0;            // 选卡瞬间的全屏技能色闪光（0.55 → 0）
    var pickFlashRGB = '255,226,150';
    var hover = { x: -999, y: -999, on: false };  // 鼠标悬停（桌面端高亮用）

    // 自动战斗（测试用）：自动躲弹走位 + 自动按推荐打分的卡 + 满充能就放大招
    var autoBattle = false;
    var expFrozen = false;   // 调试：测量伤害时不让击杀触发升级弹卡（弹卡会暂停世界）
    var autoPickT = 0;     // 弹卡后等了多久（等入场动画放完再点）
    var autoTX = W / 2, autoTY = H * 0.75;   // 自动走位的目标点（带平滑）
    var autoCool = 0;      // 玩家刚手动拖过，这段时间把控制权还给他
    var autoWhy = '';      // 当前决策理由（调试/截图看）
    var lastPickName = ''; // 上一次点了哪张卡（自动战斗审计用）

    // 通用强化：12 流派全满（36 张）之后才出，数值型、可无限叠加
    // 倍率刻意压低：原来 ×1.2/×0.92 叠 10 张就是 13 倍 DPS，机器人直接打到 300 秒不死。
    // 现在每张约 +14%/张，20 张约 ×14 倍伤害——够爽，但不会把难度曲线踩平。
    var gFire = 1, gDmg = 1, gEnergy = 1, gOver = 1, gPierce = 1;
    var extraShots = 0;      // 「弹道」卡：每次多打几发
    var pierceNum = 0;       // 「穿透」卡：子弹能穿几个
    // 稀有度：卡片颜色 = 强度，不再是「哪个流派的颜色」。
    // 玩家没义务记住 12 个流派的配色，但一眼能看出「这张比那张值钱」——
    // 蓝 < 紫 < 金 < 橙，四档压在三张卡里，选择才有轻重
    var RAR = {
      common: { name: '普通', idx: 0, line: 'rgba(86,166,255,0.92)', glow: 'rgba(70,150,255,0.92)', hi: 'rgba(178,218,255,1)', fill: 'rgba(50,120,235,0.13)' },
      rare: { name: '高级', idx: 1, line: 'rgba(179,129,255,0.94)', glow: 'rgba(168,116,255,0.94)', hi: 'rgba(222,198,255,1)', fill: 'rgba(132,86,235,0.15)' },
      epic: { name: '超级', idx: 2, line: 'rgba(255,206,112,0.96)', glow: 'rgba(255,198,90,0.96)', hi: 'rgba(255,236,190,1)', fill: 'rgba(220,165,60,0.17)' },
      legend: { name: '超高级', idx: 3, line: 'rgba(255,148,74,0.97)', glow: 'rgba(255,132,58,0.97)', hi: 'rgba(255,214,170,1)', fill: 'rgba(240,120,40,0.19)' }
    };

    // 卡片配色：颜色 = 这张卡的价值，不是「哪个流派」。
    // 蓝 = 纯数值小增幅（火力/射速/弹体/蓄能），紫 = 开新流派或进阶，
    // 金 = 质变（3 级，形态改变），橙 = 终极技。
    // 关键：三选一里必须有颜色差。第一版让 1 级流派也算「普通」，
    // 结果开局三张卡全蓝，稀有度等于没做——蓝卡只该留给纯数值增幅
    function cardRar(u) {
      if (u.tag === '终极') return RAR.legend;
      if (u.rar) return RAR[u.rar] || RAR.common;
      if (u.global) return RAR.common;
      var next = lv[u.id] + 1;
      if (next >= 3) return RAR.epic;
      return RAR.rare;
    }

    var GLOBAL_CARDS = [
      {
        // 最朴素的那一类：让「子弹变大」这种一眼看得懂的强化有地方出现
        id: 'g_size', global: true, name: '弹体增大', tag: '基础', style: 3, rar: 'common',
        desc: '子弹体积 +26%，更容易撞上，也更容易擦边加能量',
        apply: function () { gPierce *= 1.26; }
      },
      {
        id: 'g_rate', global: true, name: '射速', tag: '基础', style: 0, rar: 'common',
        desc: '射击间隔 -6%，屏幕上同时飞的弹更多',
        apply: function () { gFire *= 0.94; }
      },
      {
        id: 'g_dmg', global: true, name: '火力', tag: '基础', style: 4, rar: 'common',
        desc: '子弹伤害 +15%',
        apply: function () { gDmg *= 1.15; }
      },
      {
        id: 'g_mult', global: true, name: '弹道', tag: '弹道', style: 1, rar: 'rare',
        desc: '每次多 1 条弹道（本局永久，最多 +4，和光刺叠加；重炮舰转成每发更重）',
        apply: function () {
          extraShots++;
        }
      },
      {
        id: 'g_energy', global: true, name: '蓄能', tag: '基础', style: 3, rar: 'common',
        desc: '击杀攒的能量 +15%，过载来得更勤',
        apply: function () { gEnergy *= 1.15; }
      },
      {
        id: 'g_over', global: true, name: '过载', tag: '进阶', style: 4, rar: 'rare',
        desc: '过载持续时间 +16%',
        apply: function () { gOver *= 1.16; }
      },
      {
        id: 'g_pierce', global: true, name: '穿透', tag: '进阶', style: 2, rar: 'rare',
        desc: '子弹体积 +10% 且可以穿过 1 个敌人',
        apply: function () { gPierce *= 1.10; pierceNum++; }
      },
      // ---- 僚机：三张卡对应三种炮台弹，各自可升到 3 级，3 级解锁终极形态 ----
      {
        id: 'g_wing', global: true, name: '侧翼炮台', tag: '僚机', style: 3, rar: 'rare',
        desc: '发射减速弹（减速 40%、2 秒）。3 级「绝对零度」：命中直接冻结 1.2 秒',
        apply: function () { if (wingLv[0] < 3) wingLv[0]++; }
      },
      {
        id: 'g_wing_burn', global: true, name: '燃火炮台', tag: '僚机', style: 4, rar: 'epic',
        desc: '发射燃烧弹（命中点燃）。3 级「火墙」：命中点留火墙，3 秒持续烧一圈',
        apply: function () { if (wingLv[1] < 3) wingLv[1]++; }
      },
      {
        id: 'g_wing_rend', global: true, name: '撕裂炮台', tag: '僚机', style: 7, rar: 'legend',
        desc: '发射破甲弹（受伤 +25%、3 秒）。3 级「深层撕裂」：+50%，两发可叠到 +75%',
        apply: function () { if (wingLv[2] < 3) wingLv[2]++; }
      }
    ];

    // 融合技：两条流派都练到 3 级（各自质变之后）才会出现在卡池里。
    // 一局最多拿一个——它挤掉一个卡位，换来的是这一局独占的新机制，
    // 这是「两个满级技能撞在一起会长出新东西」的那层惊喜。
    var fused = '';                  // 最近拿到的融合技 id（兼容调试/测试口径）
    var fuseLv = {};                 // 割草肉鸽·无限融合：每个融合技可反复拿，等级无限叠
    var fuseMul = 1;                 // 融合总加成：每拿一次融合（或升华）全局伤害再 ×1.22
    function hasFuse(id) { return (fuseLv[id] || 0) > 0; }
    var dmgTotal = 0;                // 本局累计伤害，只给无头基准测试做对比用
    var meltBonus = 0;               // 融合·熔核：每吞一颗弹累积的火力加成
    var killsTotal = 0;              // 本局累计击杀，给无头基准测试做对比用
    var shipGun = 'straight';        // 当前飞船的弹道性格（开局由飞船决定）
    var shipBeamT = 0;               // 深渊号常驻光束的节流
    var FUSIONS = [
      {
        id: 'fu_frostburst', name: '霜爆', need: ['frost', 'burst'], tag: '融合', rar: 'legend',
        global: true, style: 2,
        desc: '命中即冻结 0.8 秒，同时在命中点炸开冰片，把周围一圈也冻上',
        apply: function () {
          fused = 'fu_frostburst';
          fuseLv['fu_frostburst'] = (fuseLv['fu_frostburst'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 2, 1.8);
          ring(player.x, player.y, 230, 2);
          popText(player.x, player.y - 150, '霜爆', 1, 44);
        }
      },
      {
        id: 'fu_toxicspark', name: '导电毒云', need: ['arc', 'venom'], tag: '融合', rar: 'legend',
        global: true, style: 6,
        desc: '电弧跳过的每个敌人都会挂上毒，毒顺着电弧一路扩散过去',
        apply: function () {
          fused = 'fu_toxicspark';
          fuseLv['fu_toxicspark'] = (fuseLv['fu_toxicspark'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 2, 1.8);
          ring(player.x, player.y, 230, 2);
          popText(player.x, player.y - 150, '导电毒云', 1, 44);
        }
      },
      {
        id: 'fu_gravityblade', name: '重力漩涡', need: ['orbit', 'gravity'], tag: '融合', rar: 'legend',
        global: true, style: 9,
        desc: '引力场更大，被吸住的敌人吃光刃更疼',
        apply: function () {
          fused = 'fu_gravityblade';
          fuseLv['fu_gravityblade'] = (fuseLv['fu_gravityblade'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 2, 1.8);
          ring(player.x, player.y, 230, 2);
          popText(player.x, player.y - 150, '重力漩涡', 1, 44);
        }
      },
      {
        id: 'fu_beampierce', name: '千针贯穿', need: ['shard', 'laser'], tag: '融合', rar: 'legend',
        global: true, style: 0,
        desc: '主炮每发多穿 1 个敌人，激光间隔缩到六成——弹幕变成持续光针',
        apply: function () {
          fused = 'fu_beampierce';
          fuseLv['fu_beampierce'] = (fuseLv['fu_beampierce'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 0, 1.8);
          ring(player.x, player.y, 230, 0);
          popText(player.x, player.y - 150, '千针贯穿', 1, 44);
        }
      },
      {
        id: 'fu_meltcore', name: '熔核', need: ['flame', 'devour'], tag: '融合', rar: 'legend',
        global: true, style: 5,
        desc: '每吞掉一颗敌方子弹就炸一圈火，把周围的敌人一起点着',
        apply: function () {
          fused = 'fu_meltcore';
          fuseLv['fu_meltcore'] = (fuseLv['fu_meltcore'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 1, 1.8);
          ring(player.x, player.y, 230, 1);
          popText(player.x, player.y - 150, '熔核', 1, 44);
        }
      },
      {
        id: 'fu_timelock', name: '时间锁', need: ['seek', 'stasis'], tag: '融合', rar: 'legend',
        global: true, style: 3,
        desc: '追踪弹命中即定身 0.6 秒，场上像被按了暂停',
        apply: function () {
          fused = 'fu_timelock';
          fuseLv['fu_timelock'] = (fuseLv['fu_timelock'] || 0) + 1;
          fuseMul *= 1.22;
          burst(player.x, player.y, 30, 2, 1.8);
          ring(player.x, player.y, 230, 2);
          popText(player.x, player.y - 150, '时间锁', 1, 44);
        }
      }
    ];

    var pointer = { x: W / 2, y: H - 260, active: false, auto: false };

    /* 背景预生成（只算一次） */
    var floaters = [];
    for (var i = 0; i < 70; i++) {
      floaters.push({
        x: rand(0, W), y: rand(0, H), r: rand(1.2, 3.6),
        sp: rand(6, 26), tw: rand(0, TAU), tws: rand(0.6, 1.8)
      });
    }
    var rocks = [];
    (function () {
      var pts = [], n = 14, yy = H;
      for (var b = 0; b < 3; b++) {
        pts = [];
        var baseY = H - 40 - b * 26;
        for (var k = 0; k <= n; k++) {
          pts.push({
            x: (W / n) * k,
            y: baseY - (k % 3 === 0 ? rand(20, 70) : rand(0, 26)) - b * 8
          });
        }
        rocks.push(pts);
      }
    })();

    /* ---------------- 战斗背景 · 动态层次 ----------------
     * 让「船在往前开」一眼可见：远→近四层速度差就是纵深。
     *   岩塔剪影 8~13px/s → 海藻束 26~40px/s → 鱼群/水流带（横向）→ 速度线+气泡 240~480px/s
     * 全部参数生成、不依赖图片；物件都贴边或极淡，不跟弹幕、敌机抢视线。
     */
    var seaT = 0;
    var seaFar = [], seaKelp = [], seaStreak = [], seaBub = [], seaFish = [];
    var flow = [], bokeh = [], fogB = [];
    // 前进感：三层流光 + 水雾带 + 近景散焦
    // 岩柱轮廓：10 个高度的「剖面表」，底部固定 1.05（出画），顶部随机起伏
    // 用剖面表而不是随手拉直线，侧影才有礁石的碎边，不会读成三角板
    function rockProfile() {
      return [
        1.05,
        0.58 + rand(0, 0.12),
        0.42 + rand(0, 0.14),
        0.26 + rand(0, 0.30),
        0.20 + rand(0, 0.34),
        0.32 + rand(0, 0.30),
        0.48 + rand(0, 0.26),
        0.68 + rand(0, 0.22),
        0.92 + rand(0, 0.10),
        1.05
      ];
    }
    (function initSea() {
      // 海沟岩塔：左右各 4 座，高低错落。只贴边，中央弹道区域始终干净
      // （之前放到 0.28W 以内 + 尖顶，会被误读成「迎面砸过来的黑色敌机」）
      for (var sf = 0; sf < 8; sf++) {
        var sSide = sf % 2 ? 1 : -1;
        seaFar.push({
          side: sSide,
          x: sSide > 0 ? rand(W * 0.86, W * 0.99) : rand(W * 0.01, W * 0.14),
          y: rand(-H * 0.1, H),
          w: rand(130, 230), h: rand(280, 620),
          spd: rand(8, 13), shape: rockProfile()
        });
      }
      // 海藻束：长在画面底部的礁石上，只摆动不随镜头滚动（滚动会变成一根根竖线，像下雨）
      for (var sk = 0; sk < 10; sk++) {
        var kSide = sk % 2 ? 1 : -1;
        seaKelp.push({
          side: kSide,
          x: kSide > 0 ? rand(W * 0.78, W * 0.99) : rand(W * 0.01, W * 0.22),
          y: H - rand(20, 70),
          h: rand(120, 260),
          ph: rand(0, TAU), bend: rand(0.06, 0.16)
        });
      }
      // 速度线：只画极短的一截，靠密度和速度感说话
      for (var ss = 0; ss < 44; ss++) {
        seaStreak.push({
          x: rand(0, W), y: rand(0, H), len: rand(60, 170),
          spd: rand(300, 620), a: rand(0.05, 0.16), w: rand(1, 2.6)
        });
      }
      // 气泡：串状上升（视觉上是被船甩到下方）
      for (var sb = 0; sb < 34; sb++) {
        seaBub.push({
          x: rand(0, W), y: rand(0, H), r: rand(1.6, 4.4),
          spd: rand(80, 190), sw: rand(6, 22), ph: rand(0, TAU)
        });
      }
      // 鱼群：三群横向洄游，给画面一点「活物」
      for (var sfg = 0; sfg < 3; sfg++) {
        seaFish.push({
          x: rand(0, W), y: rand(H * 0.12, H * 0.68),
          dir: Math.random() < 0.5 ? 1 : -1,
          spd: rand(56, 118), n: 5 + Math.floor(rand(0, 4)),
          size: rand(6, 12), a: rand(0.18, 0.40), ph: rand(0, TAU)
        });
      }
      /* 前进感三件套：远/中/近三层流光 + 近景散焦光斑。
       * 背景图是静的，屏幕里唯一能说明「水在往后跑」的就是这层和它们的速度差。 */
      var flowSpec = [
        { n: 130, spd: [70, 170],   len: [20, 55],   w: 1.1, a: 0.070 },
        { n: 70,  spd: [280, 520],  len: [70, 150],  w: 1.7, a: 0.110 },
        { n: 34,  spd: [700, 1150], len: [190, 420], w: 2.5, a: 0.185 }
      ];
      for (var fl3 = 0; fl3 < flowSpec.length; fl3++) {
        var sp3 = flowSpec[fl3];
        for (var fi3 = 0; fi3 < sp3.n; fi3++) {
          // 六成贴两侧让中央弹道保持干净，四成撒全屏补气势
          var edge = Math.random() < 0.6;
          var fx3 = edge ? (Math.random() < 0.5 ? rand(0, W * 0.24) : rand(W * 0.76, W)) : rand(0, W);
          flow.push({
            x: fx3, y: rand(0, H),
            spd: rand(sp3.spd[0], sp3.spd[1]),
            len: rand(sp3.len[0], sp3.len[1]),
            w: sp3.w * rand(0.8, 1.25),
            a: sp3.a * rand(0.7, 1.3),
            lk: fl3
          });
        }
      }
      // 水雾带：横向拉长的柔光坨，慢速下移。中间那团不动的背景全靠它「活」起来
      for (var fg3 = 0; fg3 < 7; fg3++) {
        fogB.push({
          x: rand(W * 0.05, W * 0.95), y: rand(-80, H),
          r: rand(120, 230), sq: rand(0.22, 0.40),
          spd: rand(110, 250), a: rand(0.035, 0.075), ph: rand(0, TAU)
        });
      }
      // 近景散焦光斑：贴着镜头掠过，制造「我在往前冲」的纵深
      for (var bk3 = 0; bk3 < 13; bk3++) {
        bokeh.push({
          x: (Math.random() < 0.5 ? rand(0, W * 0.18) : rand(W * 0.82, W)),
          y: rand(0, H), r: rand(40, 96), spd: rand(520, 980), a: rand(0.06, 0.13)
        });
      }
    })();

    function updateSea(dt) {
      seaT += dt;
      var sf2, sk2, ss2, sb2, sfi2;
      // 岩塔：整体缓缓下移，像镜头在往前推
      for (sf2 = 0; sf2 < seaFar.length; sf2++) {
        var fr = seaFar[sf2];
        fr.y += fr.spd * dt;
        if (fr.y > H + fr.h * 0.6) {
          fr.y = -fr.h - rand(20, 220);
          fr.h = rand(280, 620);
          fr.w = rand(130, 230);
          fr.shape = rockProfile();
          fr.x = fr.side > 0 ? rand(W * 0.86, W * 0.99) : rand(W * 0.01, W * 0.14);
        }
      }
      for (sk2 = 0; sk2 < seaKelp.length; sk2++) {
        seaKelp[sk2].ph += dt * 0.9;         // 只推进摆动相位，位置不动（长在海底）
      }
      for (ss2 = 0; ss2 < seaStreak.length; ss2++) {
        var stk = seaStreak[ss2];
        stk.y += stk.spd * dt * (1 + rushAmt() * 1.1);
        if (stk.y > H + stk.len) {
          stk.y = -stk.len - rand(0, H * 0.35);
          stk.x = rand(0, W); stk.len = rand(46, 150); stk.spd = rand(240, 480);
        }
      }

      for (var fg2 = 0; fg2 < fogB.length; fg2++) {
        var fo2 = fogB[fg2];
        fo2.y += fo2.spd * dt;
        fo2.ph += dt * 0.5;
        if (fo2.y > H + fo2.r) { fo2.y = -fo2.r - rand(0, H * 0.4); fo2.x = rand(W * 0.05, W * 0.95); }
      }
      for (sb2 = 0; sb2 < seaBub.length; sb2++) {
        var bb2 = seaBub[sb2];
        bb2.y += bb2.spd * dt;
        if (bb2.y > H + 12) { bb2.y = -12; bb2.x = rand(0, W); bb2.r = rand(1.6, 4.4); }
      }
      for (sfi2 = 0; sfi2 < seaFish.length; sfi2++) {
        var fp = seaFish[sfi2];
        fp.x += fp.dir * fp.spd * dt;
        fp.y += fp.spd * 0.22 * dt;
        if (fp.x < -240 || fp.x > W + 240 || fp.y > H * 0.82) {
          fp.dir = Math.random() < 0.5 ? 1 : -1;
          fp.x = fp.dir > 0 ? -rand(80, 220) : W + rand(80, 220);
          fp.y = rand(H * 0.10, H * 0.62);
          fp.spd = rand(56, 118);
          fp.n = 5 + Math.floor(rand(0, 4));
        }
      }
      // 流光 / 散焦：一直往下跑，出画就从顶上重来（这一层没有起点，只有速度）
      for (var fl4 = 0; fl4 < flow.length; fl4++) {
        var ff4 = flow[fl4];
        ff4.y += ff4.spd * dt * (1 + rushAmt() * 0.9);
        if (ff4.y > H + ff4.len) {
          ff4.y = -ff4.len - rand(0, H * 0.5);
          ff4.x = Math.random() < 0.7
            ? (Math.random() < 0.5 ? rand(0, W * 0.22) : rand(W * 0.78, W))
            : rand(0, W);
        }
      }
      for (var bk4 = 0; bk4 < bokeh.length; bk4++) {
        var bo4 = bokeh[bk4];
        bo4.y += bo4.spd * dt;
        if (bo4.y > H + bo4.r) {
          bo4.y = -bo4.r - rand(0, H * 0.3);
          bo4.x = Math.random() < 0.5 ? rand(0, W * 0.16) : rand(W * 0.84, W);
          bo4.r = rand(34, 86);
        }
      }
    }


    /* ------------------------------------------------------------------ *
     * 粒子 / 特效
     * ------------------------------------------------------------------ */
    function burst(x, y, n, color, power) {
      if (particles.count() >= CFG.maxParticles) return;
      for (var i = 0; i < n; i++) {
        var p = particles.acquire();
        var a = rand(0, TAU), sp = rand(60, 260) * (power || 1);
        p.x = x; p.y = y;
        p.vx = Math.cos(a) * sp; p.vy = Math.sin(a) * sp;
        p.r = rand(2, 7);
        p.ttl = rand(0.35, 0.85); p.life = 0;
        p.color = color; p.kind = 0;
      }
    }
    // 技能特效层：闪电折线 + 彩色火花。
    // 通用粒子只是「爆炸」，看不出是哪条流派；闪电和火花颜色自由、形状明确，
    // 选了电弧能看到雷、选了灼烧能看到火、选了光爆能看到星芒。
    var bolts = [], sparks = [];
    // 火墙：燃火炮台 3 级的产物，命中点留下的一小片持续燃烧区
    var fireWalls = [];
    function addBolt(x1, y1, x2, y2, col, w, jit) {
      if (bolts.length >= 18) bolts.shift();
      bolts.push({
        x1: x1, y1: y1, x2: x2, y2: y2, a: 0, ttl: 0.22,
        w: w || 3.5, col: col, jit: jit === undefined ? 20 : jit
      });
    }
    function skillSpark(x, y, n, col, spd, size, ttl, dirY) {
      for (var i = 0; i < n; i++) {
        if (sparks.length >= 130) return;
        var ang = rand(0, TAU), sp = rand(spd * 0.35, spd);
        sparks.push({
          x: x, y: y,
          vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp + (dirY || 0),
          r: rand(size * 0.45, size), a: 0,
          ttl: ttl || rand(0.28, 0.5), col: col
        });
      }
    }

    // 陨火（流派「陨火」的签名）：从画面上方砸下来的火球。落点先在地上画一个收缩的
// 准心圈，玩家/敌人都有 0.5 秒时间看见它要砸哪——这才是「轰击类」的节奏，
// 不然只是屏幕上一团无名火
    var meteors = [];
    var meteorT = 0;
    var ambT = 0;
    // 流派氛围：常驻在机体周围的小颗粒，不同流派不同颜色/方向。
    // 这一层不造成伤害，只负责「这艘船现在带火/带冰/带电」的持续证据
    function ambientSkillFx(dt) {
      ambT -= dt;
      if (ambT > 0) return;
      ambT = 0.09;
      var px = player.x, py = player.y;
      if (lv.flame > 0) skillSpark(px + rand(-90, 90), py + rand(-10, 70), 1, 'rgba(255,150,70,', 80, 3.4, 0.8, -150);
      if (lv.frost > 0) skillSpark(px + rand(-120, 120), py + rand(-110, 40), 1, 'rgba(180,235,255,', 34, 2.6, 1.2, 50);
      if (lv.arc > 0 && Math.random() < 0.16) {
        var aa = rand(0, TAU), ad = rand(46, 96);
        addBolt(px, py, px + Math.cos(aa) * ad, py + Math.sin(aa) * ad, 'rgba(168,190,255,', 2.2, 12);
      }
      if (lv.gravity > 0) {
        var ga = rand(0, TAU), gd = rand(140, 240);
        skillSpark(px + Math.cos(ga) * gd, py + Math.sin(ga) * gd, 1, 'rgba(170,140,255,', 26, 3.2, 0.9, 0);
      }
      if (lv.orbit > 0 && Math.random() < 0.5) {
        var oa2 = rand(0, TAU), od = rand(62, 108);
        skillSpark(px + Math.cos(oa2) * od, py + Math.sin(oa2) * od * 0.85, 1, 'rgba(120,255,220,', 30, 2.4, 0.45, 0);
      }
      if (lv.laser > 0 && Math.random() < 0.3) {
        skillSpark(px + rand(-70, 70), py + rand(-70, 70), 1, 'rgba(200,150,255,', 40, 2.2, 0.4, 0);
      }
    }
    function spawnMeteor(tx, ty, dmg, rad) {
      if (meteors.length >= 10) meteors.shift();
      meteors.push({
        x: tx, y: ty, r: rad, dmg: dmg,
        t: 0, dur: 0.52, h: 620 + rand(0, 140),
        sway: rand(-1, 1) * 0.4
      });
    }
    function ring(x, y, max, color) {
      // 冲击环限流：否则满屏都是圈，看着像图层 bug
      if (rings.count() >= 8) return;
      var r = rings.acquire();
      r.x = x; r.y = y; r.r = 12; r.max = max; r.life = 0; r.ttl = 0.45; r.color = color;
    }
    function trail(x, y, color) {
      if (particles.count() > CFG.maxParticles) return;
      var p = particles.acquire();
      p.x = x + rand(-6, 6); p.y = y;
      p.vx = rand(-30, 30); p.vy = rand(80, 180);
      p.r = rand(3, 9); p.ttl = rand(0.25, 0.5); p.life = 0;
      p.color = color; p.kind = 1;
    }

    // 击杀掉落的光尘：先向四周弹开，靠近玩家后被吸过去
    function spawnOrbs(x, y, n, val) {
      for (var i = 0; i < n; i++) {
        if (orbs.count() >= CFG.maxOrbs) return;
        var o = orbs.acquire();
        var a = rand(0, TAU), sp = rand(80, 230);
        o.x = x; o.y = y;
        o.vx = Math.cos(a) * sp; o.vy = Math.sin(a) * sp;
        o.r = rand(3.5, 6.2);
        o.val = val;
        o.t = 0; o.ttl = 5.5; o.mag = 0;
      }
    }

    // 伤害飘字：col 0=青白 1=金 2=绿
    function popText(x, y, txt, col, sz) {
      if (pops.count() >= CFG.maxPops) return;
      var p = pops.acquire();
      p.x = x + rand(-20, 20); p.y = y + rand(-4, 4);
      p.vy = -rand(72, 118); p.t = 0; p.ttl = 0.78;
      p.txt = txt; p.col = col || 0; p.sz = sz || 24;
    }

    // 伤害数字：小于 10 保留一位小数，大了就取整
    function fmtDmg(d) {
      var v = Math.round(d);
      return String(v < 1 ? 1 : v);
    }

    /* ------------------------------------------------------------------ *
     * 开局 / 重开
     * ------------------------------------------------------------------ */
    function reset() {
      bullets.releaseAll(); eBullets.releaseAll(); enemies.releaseAll();
      particles.releaseAll(); rings.releaseAll(); orbs.releaseAll(); pops.releaseAll();
      score = 0; wave = 0;
      endlessBoss = 0;     // 无尽每局重算：第一只 Boss 之前是「很温和」的开局
      stage = mode === 'endless' ? 1 : Math.max(1, Math.min(MAX_STAGE, curPick()));
      // 每关一个弱点元素，按 4 循环：第 1 关物理、第 2 关火、第 3 关冰、第 4 关雷……
      // 无尽模式固定物理，靠波次里的怪自己带弱点
      stageWeak = mode === 'endless' ? 'phys' : pickStageWeak(stage);
      winFlag = false; lastStageGain = 0; lastClearBonus = 0; lastDrops = []; lastDungeonNote = '';
      lastStars = 0; lastFirstBonus = 0; lastNewStar = false;
      waveTimer = 0; spawnTimer = 0; bossAlive = false;
      shake = 0; redFlash = 0;
      zoomPunch = 0; slowT = 0;
      combo = 0; comboT = 0; graze = 0; grazeFlash = 0;
      // 上一局残留的演出/选卡状态要清干净：顿帧、选卡横幅、全屏染色、收尾动画都可能跨局漏到新一局
      hitStop = 0; comboPulse = 0; if (skillToast) skillToast.t = 0; pickFlashT = 0; pickFx = null; cardExit = 0;
      adUsed = false;
      hintT = 2.6;         // 一进局先给两秒半的操作提示，之后淡出不再出现
      player.x = worldW() / 2; player.y = worldH() / 2; player.tx = player.x; player.ty = player.y;   // 大地图：开局站地图正中，相机跟上，四面合围
      player.faceA = -Math.PI / 2; player.turnV = 0; player.bank = 0;   // 舰体朝上，别接着上一局的角度
      camX = clamp(player.x - viewW() / 2, 0, Math.max(0, worldW() - viewW()));
      camY = clamp(player.y - viewH() / 2, 0, Math.max(0, worldH() - viewH()));
      player.energy = CFG.energyStart + meta.tech.cap * 9 + eqVal('energy');
      player.lives = CFG.lives + meta.tech.hull;
      // 防线：漏怪不再直接扣命，而是先啃防线。5 条命 + 一条可升级的耐久条，
      // 容错从「漏 5 只就死」变成「漏十几只才死一次」，深关才有腾挪空间
      guardMax = 100 + eqVal('guard');
      guard = guardMax;
      player.invuln = meta.gear === 1 ? 1.6 : 0; player.fireT = 0;
      player.hurtFlash = 0; player.overload = 0; player.overloadT = 0;
      wingLv[0] = 0; wingLv[1] = 0; wingLv[2] = 0;
      wingFireT[0] = 0; wingFireT[1] = 0; wingFireT[2] = 0;
      wingInit[0] = false; wingInit[1] = false; wingInit[2] = false;
      bolts.length = 0; sparks.length = 0; fireWalls.length = 0;
      fused = '';
      fuseLv = {};
      fuseMul = 1;
      dmgTotal = 0;
      meltBonus = 0;
      killsTotal = 0;
      level = 1; pendingCards = 0; killCardAcc = 0; KILL_CARD_NEED = 28;
      lv.shard = 0; lv.arc = 0; lv.frost = 0; lv.seek = 0; lv.burst = 0;
      lv.flame = 0; lv.venom = 0; lv.laser = 0; lv.orbit = 0; lv.gravity = 0;
      lv.devour = 0; lv.stasis = 0; stasisT = 0; stasisCd = 0;
      laserT = 0; orbitA = 0; gravityPull = 0; gImplT = 0; shipBeamT = 0;
      // 局外科技 + 飞船：只在开局生效，不混进局内抽卡
      var sh = SHIPS[meta.ship] || SHIPS[0];
      shipGun = sh.gun || 'straight';
      // 机体特性：每艘船一套独立规则（不只是数值）
      shipTrait = sh.trait || '';
      tideT = 0; tideMul = 1; mawKill = 0; mawMul = 1;
      rifts.length = 0; riftCd = 6; lampAbsorb = 0;
      // 战机强化：每级 +5% 伤害、射速小幅提升、每 3 级 +1 命（最多 +3）
      var sLv = shipLvOf(meta.ship);
      // 关卡预置战力：一关一局意味着一到第 10 关又是 Lv1 开局，血量却已经乘过了。
      // 补的斜率（0.07）略低于血量斜率（0.12）：每深一关依旧更吃力，只是不吃力到没法玩。
      var stagePow = 1 + (stage - 1) * 0.07;
      gDmg = (1 + meta.tech.gun * 0.06 + eqPct('dmg')) * sh.dmg * stagePow * (1 + sLv * 0.05);
      gFire = Math.pow(0.96, meta.tech.cd) * Math.max(0.55, 1 - eqPct('rate')) / sh.rate * (1 - sLv * 0.012);
      gEnergy = 1;
      gOver = meta.gear === 2 ? 1.35 : 1;
      gPierce = 1;
      extraShots = 0; pierceNum = 0;
      // 调试参数 ?extra=N ：模拟装备散射词缀，验证直射舰的弹道起步
      if (typeof location !== 'undefined' && location.search) {
        var em = location.search.match(/extra=(\d)/);
        if (em) extraShots = parseInt(em[1], 10);
      }
      player.lives += sh.hull + Math.floor(sLv / 3);
      lifeMax = player.lives;
      orbPullMul = 1 + meta.tech.mag * 0.14 + (meta.gear === 3 ? 0.60 : 0);
      cards = []; cardLock = 0;
      // 飞船定死这一局带哪个终极技；第 9 张卡改成「这个终极技往哪边长」
      ultType = sh.ult || 0;
      ultCharge = 0; ultFx = 0; ultBtnFlash = 0; frenzyT = 0; lureT = 0;
      ultBeamT = 0; ultBeamTick = 0; ultBeamPow = 0; ultSweepT = 0; ultSweepY = 0; ultSlashLeft = 0; ultSlashT = 0;
      ultMeteors.length = 0; ultWaves.length = 0; ultVoidT = 0; ultVoidDur = 0; ultVoidPow = 0; ultVoidTick = 0; ultVoidBoom = true;
      aimA = -Math.PI / 2;
      summons.releaseAll();
      ultDmgMul = (sh.ultMul || 1); ultNeedMul = sh.ultNeed * Math.max(0.5, 1 - eqPct('ult')); ultDurMul = 1;
      lureHitT = [0, 0, 0]; ultGiven = false;
      // 装备特性：开局一次性读进战斗参数（穿透 / 散射 / 防线 / 能量 / 射速 / 大招节奏）
      // 放在最后统一应用，避免被上面那些 reset 把值又清掉
      var af = eqAffixSum();
      if (af.pierce) pierceNum += af.pierce;
      if (af.spread) extraShots += af.spread;
      if (af.dmg) gDmg *= (1 + af.dmg);
      if (af.guard) { guardMax += af.guard; guard = guardMax; }
      if (af.hp) { guardMax *= (1 + af.hp); guard = guardMax; }   // 铁壁套：血量上限
      if (af.energy) player.energy += af.energy;
      if (af.rate) gFire *= Math.max(0.5, 1 - af.rate);
      if (af.ultneed) ultNeedMul *= Math.max(0.55, 1 - af.ultneed);
      if (af.ultdur) ultDurMul *= (1 + af.ultdur);
      // 典藏舰的机体机制：吸星 / 潮涌 / 虚空统御
      shipFxT = shipCdOf();
      // 套装机制：数值部分已经在上面落进参数了，这里只记「哪套到了几件」，机制按件数启用
      var nsFx = eqNamedSet();
      setFx = { deep: 0, iron: 0, thunder: 0, wind: 0 };
      for (var fx2 = 0; fx2 < nsFx.list.length; fx2++) {
        var itFx = nsFx.list[fx2];
        if (itFx.id === 0) setFx.deep = itFx.n;
        else if (itFx.id === 1) setFx.iron = itFx.n;
        else if (itFx.id === 2) setFx.thunder = itFx.n;
        else if (itFx.id === 3) setFx.wind = itFx.n;
      }
      setKillCnt = 0;
      setIronSave = setFx.iron >= 6 ? 2 : 0;
      setWindT = 0;
      setWindCd = setFx.wind >= 5 ? 7 : 0;
      setArcT = 0;
      setUltT = 0;
      leakCnt = 0;
      // 注意：不要在这里清 pointer.active，否则玩家按住不放时会变成不开火
      nextWave();
    }

    /* ------------------------------------------------------------------ *
     * 局内成长：清波给卡 + 三选一
     * 升级节奏跟波次走，不跟击杀数走——否则一局杀几千只，等级会爆表
     * ------------------------------------------------------------------ */
    function queueCards(n) {
      pendingCards += n;
      if (pendingCards > 0 && state === 'playing') openLevelUp();
    }

    /* ---------------- 升级经验 ----------------
     * 照《向僵尸开炮》：一级一个技能，一次只弹一张卡。
     * 开局 Lv1 什么都没有，第一波里就升到 Lv3-4（前期连弹几张是原作的手感），
     * 越往后每级要的经验越多，一关 5 波下来大约 Lv11-13。
     * ------------------------------------------ */
    function expNeed(l) { return Math.round(26 + l * 3); }   // 割草肉鸽：三四个回合就能升一级、连拿卡，构筑滚起来才爽
    function gainExp(n) {
      if (expFrozen) return;              // 测试口径：测量大招/靶场伤害时冻结升级弹卡，避免世界被选卡暂停
      killCardAcc += n;
      var guardExp = 0;
      while (killCardAcc >= KILL_CARD_NEED && guardExp++ < 10) {
        killCardAcc -= KILL_CARD_NEED;
        level++;
        KILL_CARD_NEED = expNeed(level);
        queueCards(1);                      // 升一级 = 一次三选一，不多给
        // 飘字去掉了：选完卡会弹「本局获得 XXX Lv N」横幅，同一件事说两遍反而挡视野
        sfx('wave', 0.75);
      }
    }

    function openLevelUp() {
      if (pendingCards <= 0) { setState('playing'); return; }
      // 第 9 张卡固定改成「终极技强化三选一」：一局只有这一次
      // 选的是「这一局的终极技往哪个方向长」，不是换技能——飞船已经定死了带哪个
      if (!ultGiven && level >= 9) {
        ultGiven = true;
        cards = ULT_UPGRADES.slice();
      } else {
        cards = rollCards();
      }
      if (!cards.length) { pendingCards = 0; setState('playing'); return; }
      cardLock = 0.18;
      autoPickT = 0;
      levelupT = 0;
      cardExit = 0;
      pickFx = null;
      setState('levelup');
      sfx('wave', 1);
    }

    // 抽三张：已投资的流派权重更高，让「随机」是可以经营的
    // 同时限制「一局同时能开几条流派」：12 条全开等于 12 个独立伤害源叠加，
    // 实测后期变成无敌（机器人 300 秒不死）。上限 6 条，多出来的卡不会再出现，
    // 逼玩家做取舍——这也正是肉鸽的味道。
    // 一局最多开 8 条流派。原来 6 条是按「一局 22 张卡」配的；
    // 加了击杀攒卡之后一局能到 Lv32，6 条装不下，卡会被迫全灌进通用强化，
    // 质变（3 级）反而更难吃到。8 条 × 3 级 = 24 张，才配得上 Lv30 的卡量
    var MAX_LINES = 8;
    function rollCards() {
      // 通用卡池：僚机卡已经挂上（或三台挂满）就不该再出现，
      // 否则抽到一张「什么都不做」的卡，是纯粹的挫败
      function globalPool() {
        var p = [];
        for (var i = 0; i < GLOBAL_CARDS.length; i++) {
          var g = GLOBAL_CARDS[i];
          var isWing = g.id === 'g_wing' || g.id === 'g_wing_burn' || g.id === 'g_wing_rend';
          if (isWing) {
            var wi2 = g.id === 'g_wing' ? 0 : (g.id === 'g_wing_burn' ? 1 : 2);
            if (wingLv[wi2] >= 3) continue;   // 这台炮台已经练满，再给就是废卡
          }
          p.push(g);
          // 「弹道」卡是本局唯一能叠加弹道条数的通用卡（最多 +4），权重 ×2，
          // 保证它不会在 11 张通用卡里被稀释到几乎抽不到
          if (g.id === 'g_mult' && extraShots < 4) p.push(g);
        }
        return p;
      }

      // 先数已经开了几条流派（八条池子以外的老机制卡不算，它们不进抽卡池）
      var activeLines = 0;
      for (var ai = 0; ai < UPGRADES.length; ai++) {
        if (SKILL_POOL.indexOf(UPGRADES[ai].id) < 0) continue;
        if (lv[UPGRADES[ai].id] > 0) activeLines++;
      }

      var pool = [];
      var ck = coreSkin();
      for (var i = 0; i < UPGRADES.length; i++) {
        var u = UPGRADES[i];
        if (SKILL_POOL.indexOf(u.id) < 0) continue;   // 只出八条：种类少一点，每条才记得住
        var cur = lv[u.id];
        var overcap = cur >= MAX_LV;      // 满级后仍可继续研习：变成「超载」卡，等级不封顶
        // 新流派：已经开满 8 条就不再给
        if (cur === 0 && activeLines >= MAX_LINES) continue;
        var w = overcap ? 1 : (cur > 0 ? 3 : 1);          // 已点过的更容易再来
        // 弹道是唯一一条直接加「弹道条数」的流派：永远多给一点基础权重，
        // 否则 8 条流派的上限一扣，整局都可能抽不到光刺，屏幕上只剩一条弹流
        if (u.id === 'shard') w += 2;
        // 开局核心：绑定的那条线常驻加权，它的「搭档」次之。
        // 这一层是让「构筑有意图」——玩家选刺核，就是奔着光刺+光爆去的那一局
        if (u.id === ck.line) w += 4;
        else if (u.id === ck.twin) w += 1;
        var cardU = overcap ? {
          id: u.id, name: u.name + '·超载', tag: '超载', style: u.style, rar: 'epic', overcap: true,
          desc: '已满级（Lv ' + cur + '），继续研习：全局伤害再 +15%'
        } : u;
        for (var k = 0; k < w; k++) pool.push(cardU);
      }
      // 池子空了就出通用强化：升级永远有意义
      if (!pool.length) {
        var gp = globalPool();
        var g3 = [];
        for (var gi = 0; gi < 3 && gp.length; gi++) {
          g3.push(gp.splice(randInt(0, gp.length - 1), 1)[0]);
        }
        return g3;
      }
      var picked = [], ids = {};
      // 开局第一张必给「核心绑定的那条线」：否则「选了核心却死活抽不到」比纯随机还糟。
      // 只强保第一张，之后靠上面的权重自然倾斜，不至于每局开局都长得一模一样
      if (lv[ck.line] === 0 && level <= 1) {
        for (var fi = 0; fi < UPGRADES.length; fi++) {
          if (UPGRADES[fi].id === ck.line) {
            picked.push(UPGRADES[fi]);
            ids[ck.line] = 1;
            break;
          }
        }
      }

      var guard = 0;
      while (picked.length < 3 && guard < 60) {
        guard++;
        if (!pool.length) break;            // 池子被抽空时直接走通用卡补位，别拿到 undefined 卡
        var idx = randInt(0, pool.length - 1);
        var u2 = pool[idx];
        if (!u2 || ids[u2.id]) continue;
        ids[u2.id] = 1;
        picked.push(u2);
      }
      // 流派池抽完了，剩下的位置用通用卡补
      while (picked.length < 3 && guard < 120) {
        guard++;
        var gpl2 = globalPool();
        if (!gpl2.length) break;
        var g2 = gpl2[randInt(0, gpl2.length - 1)];
        if (!g2 || ids[g2.id]) continue;
        ids[g2.id] = 1; picked.push(g2);
      }

      // 45% 概率把其中一张换成「基础增幅」（弹体增大 / 射速 / 火力…）：
      // 让最朴素、一眼看得懂的强化永远有机会出现。
      // 但不能挤掉流派——流派是构筑主线，占太多会让质变更难吃到，
      // 所以只换掉一张，保证三选一里至少还有两条流派
      if (pool.length >= 2 && picked.length >= 2 && Math.random() < 0.45) {
        var gpl3 = globalPool();
        if (gpl3.length) {
          var gc = gpl3[randInt(0, gpl3.length - 1)];
          if (gc && !ids[gc.id]) picked[picked.length - 1] = gc;
        }
      }

      // 融合引导：已经有一条流派摸到 3 级、但配对的那条还没到 3 级，
      // 就把配对流派塞进卡位，保证「融合」这条路玩家够得着
      {
        var hintId = '';
        for (var hf = 0; hf < FUSIONS.length; hf++) {
          var fh = FUSIONS[hf];
          if (lv[fh.need[0]] >= 3 && lv[fh.need[1]] < 3) { hintId = fh.need[1]; break; }
          if (lv[fh.need[1]] >= 3 && lv[fh.need[0]] < 3) { hintId = fh.need[0]; break; }
        }
        if (hintId && !ids[hintId]) {
          var hintCard = null;
          for (var hu = 0; hu < UPGRADES.length; hu++) {
            if (UPGRADES[hu].id === hintId) { hintCard = UPGRADES[hu]; break; }
          }
          if (hintCard) {
            if (picked.length >= 3) picked[2] = hintCard; else picked.push(hintCard);
          }
        }
      }

      // 融合技（无限融合）：任意两条流派都到 3 级就能拿融合卡；已经拿过的融合还能反复「升华」，
      // 每次再 ×1.22 全局伤害，等级不封顶。放在最后一步，保证不会被随机替换掉
      {
        var avail = [];
        for (var fui = 0; fui < FUSIONS.length; fui++) {
          var fuc = FUSIONS[fui];
          if (lv[fuc.need[0]] >= 3 && lv[fuc.need[1]] >= 3 && !ids[fuc.id]) avail.push(fuc);
        }
        if (avail.length) {
          var fx0 = avail[randInt(0, avail.length - 1)];
          var fl0 = fuseLv[fx0.id] || 0;
          var fcard = {
            id: fx0.id, name: fx0.name + (fl0 > 0 ? '·升华' + (fl0 + 1) : ''), need: fx0.need,
            tag: '融合', rar: 'legend', global: true, style: fx0.style,
            desc: fl0 > 0 ? ('再次融合：' + fx0.desc + '；全局伤害再 ×1.22') : fx0.desc,
            apply: fx0.apply
          };
          // 有三张就挤掉最后一张（保证一定是三选一），否则直接补上去
          if (picked.length >= 3) picked[2] = fcard; else picked.push(fcard);
        }
      }
      return picked;
    }

    function chooseCard(u, idx, fast) {
      if (state !== 'levelup' || cardExit > 0) return;
      lastPickName = u.name || '';
      if (u.tag === '终极') {
        // 旧路径：万一还有直接换终极技的卡
        ultType = ULT.indexOf(u);
        if (ultType < 0) ultType = 0;
        ultCharge = 0;
        burst(player.x, player.y, 24, 1, 1.6);
        ring(player.x, player.y, 140, 1);
      } else if (u.tag === '终极强化') {
        // 终极技强化：不改大招本体，只放大它的威力/频率/范围
        u.apply();
        ultCharge = 0;
        burst(player.x, player.y, 24, 1, 1.6);
        ring(player.x, player.y, 140, 1);
      } else if (u.global) u.apply();
      else if (u.overcap) { lv[u.id] = (lv[u.id] || MAX_LV) + 1; gDmg *= 1.15; }   // 超载：满级后继续叠，等级无上限
      else lv[u.id] = Math.min(MAX_LV, lv[u.id] + 1);
      // 选完立刻告诉玩家「拿到了什么、现在几级」——不是一圈白光，是一次带名字的宣告
      var tcol = 'rgba(255,226,150,0.95)';
      for (var ui3 = 0; ui3 < UPGRADES.length; ui3++) {
        if (UPGRADES[ui3].id === u.id) { tcol = CARD_STYLE[ui3] ? CARD_STYLE[ui3].hi : tcol; break; }
      }
      var sStyled = skillStyle(u.id);
      if (sStyled) tcol = 'rgba(' + sStyled.col + ',1)';
      var newLv = (u.id && lv[u.id] !== undefined) ? lv[u.id] : (u.tag === '融合' ? (fuseLv[u.id] || 0) : 0);
      skillToast = {
        t: 2.8, name: u.name || '', lv: newLv, col: tcol,
        style: sStyled || null, isNew: !!sStyled && newLv === 1
      };
      // 演出：技能色全屏闪 + 短顿帧 + 签名爆发。玩家闭着眼也知道刚才点的是「雷链」还是「陨火」
      pickFlashT = 0.55;
      pickFlashRGB = sStyled ? sStyled.col : '255,226,150';
      hitStop = Math.max(hitStop, 0.085);
      skillSignature(u.id, sStyled);
      // 3 级「形态质变」、5 级「终极形态」：不是只在横幅上多写一行字，而是全屏真的演一次
      if (sStyled && !u.overcap && (newLv === 3 || newLv >= MAX_LV)) {
        var milestone = newLv >= MAX_LV ? 5 : 3;
        skillMilestone(u.id, sStyled, milestone);
        if (milestone === 5) {
          pickFlashT = 1.3;                       // 满级：全屏染色多停一拍
          slowT = Math.max(slowT, 0.55);          // 0.55 秒子弹时间
          slowAmt = 0.38;
          hitStop = Math.max(hitStop, 0.12);
          shockPunch(1, sStyled.col);
        } else {
          hitStop = Math.max(hitStop, 0.10);
          shockPunch(0.78, sStyled.col);
        }
      }
      sfx('power', 0.95);
      sfx('killBig', 0.45);
      // 等级只由经验决定（gainExp 里已经 +1 了），选卡不再额外加级，
      // 否则一级涨两次，「一级一个技能」直接变成「一级两个技能」
      pendingCards--;
      sfx('kill', 1);
      // 选完卡给 0.8 秒无敌：刚变强就被撞死是最扫兴的体验
      player.invuln = Math.max(player.invuln, 0.8);
      shake = Math.max(shake, 6);
      burst(player.x, player.y, 16, 0, 1.1);
      ring(player.x, player.y, 80, 0);
      // 自动化测试走即时路径；玩家走 0.2 秒白闪，选中的卡放大一下再走
      if (fast) {
        finishPick();
        return;
      }
      pickFx = { i: (idx === undefined ? 0 : idx), t: 0 };
      cardExit = 0.16;
    }

    function finishPick() {
      pickFx = null;
      cardExit = 0;
      cards = [];
      if (pendingCards > 0) openLevelUp();
      else setState('playing');
    }
    function setState(s) {
      if (state === s) return;
      state = s;
      if (s === 'over') overTime = time;
      onStateChange(s, { score: score, wave: wave, best: best });
    }
    function begin() {
      dungeon = null;
      // 体验卡到点就先退回去，不能拿一条已经过期的船开局
      if (trialCheck()) {
        homeToast = { t: 2.4, gain: 0, txt: '典藏体验已结束，已换回原舰' };
      }
      reset();
      setState('playing');
    }
    // 副本出击：难度用「这一层的关卡号」，所以奖励和难度天然对齐，
    // 而且不需要另做一套刷怪逻辑——只是把掉落换掉、不推进主线进度
    function beginDungeon(kind, tier) {
      if (!dungeonEqOpen(tier)) { sfx('empty', 0.9); return false; }
      dungeon = { kind: 'eq', tier: tier };
      mode = 'stage';
      // 装备副本的 tier 是「1..4 个大型副本」，实际打的关卡是 5 / 10 / 15 / 20
      var pickStage2 = dgEqTierNo(tier);
      pickStage = Math.max(1, Math.min(MAX_STAGE, pickStage2));
      reset();
      setState('playing');
      return true;
    }
    // 主页可选的关卡范围：1 .. 已解锁的最深一关（meta.bestStage 指的是「下一次该打的那关」）
    function pickStageHi() { return Math.max(1, Math.min(MAX_STAGE, meta.bestStage || 1)); }
    function curPick() {
      var hi = pickStageHi();
      if (pickStage < 1 || pickStage > hi) pickStage = hi;
      return pickStage;
    }
    // 回主页：核心已经在 stageClear/gameOver 里进了账，这里只负责给一次可见反馈
    function goHome() {
      var keep = homeToast && homeToast.txt;          // 「新解锁」这条不能被核心入账盖掉
      if (lastCoreGain > 0) homeToast = { t: 3.2, gain: lastCoreGain, txt: keep || null };
      else if (keep) homeToast = { t: 3.2, gain: 0, txt: keep };
      homeTab = 'fight';
      setState('ready');
      sfx('wave', 0.7);
    }
    function gameOver(win) {
      winFlag = !!win;
      if (score > best) { best = score; storage.set('deepsea_best', String(best)); }
      if (mode === 'endless' && wave > (meta.bestEndless || 0)) {
        meta.bestEndless = wave;
      }
      // 核心就在这里统一入账：按本局得分折算 + 通关额外奖励。
      // 输了也有一点（"失败也有收获"是这类游戏留住人的关键），只是没有通关那份
      lastStars = 0; lastFirstBonus = 0; lastNewStar = false;
      if (win && mode === 'stage' && !dungeon) {
        // 星级按「这一局的得分」评，取历史最高存着，关卡页和章节奖励都读这个
        var prevSt = stageStars(stage), nowSt = starsFor(stage, score);
        lastStars = nowSt;
        if (!meta.stars) meta.stars = {};
        if (nowSt > prevSt) { meta.stars[stage] = nowSt; lastNewStar = true; }
        // 首通奖励：这一关第一次打通才发，重打不重复给
        if (!meta.first) meta.first = {};
        if (!meta.first[stage]) {
          meta.first[stage] = 1;
          lastFirstBonus = 150 + stage * 30;
          meta.frag = (meta.frag || 0) + 15;               // 首通再补一点碎片，往典藏舰上凑
        }
      }
      lastCoreGain = earnCores() + (win ? (lastClearBonus || 0) : 0) + lastFirstBonus;
      meta.cores += lastCoreGain;
      saveMeta();
      setState('over');
    }

    /* ------------------------------------------------------------------ *
     * 波次
     * ------------------------------------------------------------------ */
    // 敌人血量随波次成长：玩家的构筑越叠越强，怪也必须跟着变硬，
    // 否则从中盘开始就没有威胁了（冒烟测试里机器人 240 秒满血不死）
    // 关卡制难度：一关一局意味着玩家每关都从 Lv1 重来，所以血量不能按「全局进度」指数爆炸。
    // 拆两层：关内 6 波温和爬升（吃局内构筑），关与关之间只加一点点（0.10/关）。
    // 加太狠会变成「第 5 关 8 秒暴死」——刷怪密度是恒定 4 只/0.1~0.3 秒，怪一厚就立刻积压到
    // cap 60，然后整屏同时漏下去，5 条命一秒扣光。真正拉开难度的是怪种、Boss 弹幕档位和玩家失误。
    function hpMul() {
      var diff = CFG.stageDiff || 1;
      // 无尽：开局按「很简单」给（0.18/波），真正的台阶来自 Boss——每清一只全场 ×2。
      // 用 2^N 而不是线性，是因为无尽是无限波，玩家构筑也在指数成长
      if (mode === 'endless') return (0.75 + (wave - 1) * 0.18) * Math.pow(2, endlessBoss) * diff;
      // 关内爬升：任何关的第 1 波都不再是「纸糊」，浅关 0.34/波，深关 0.46/波
      var wSlope = stage <= 4 ? 0.28 : 0.42;
      var inStage = wave <= 2 ? (0.70 + (wave - 1) * 0.40) : (1 + (wave - 1) * wSlope);
      // 第 4 关起再压一层下限：新号拿初始战机推到第 5 关时，小怪不能「露头就碎」，
      // 起码要吃 6-8 发。下限按关卡线性抬，不让前 3 关劝退新人
      if (stage >= 4) inStage = Math.max(inStage, 0);
      // 关与关之间：前 5 关 0.06/关，第 6 关起 0.42/关（后面每一关都是实打实的台阶）
      var stageMul = stage <= 3 ? (1 + (stage - 1) * 0.08)
        : (1.25 + (stage - 4) * 0.38);
      // 装备副本：同关卡 ×2 的血量。四个副本都是「回头刷」，靠装备换效率，所以比主线狠
      if (dungeon && dungeon.kind === 'eq') return inStage * stageMul * DG_DIFF * diff;
      return inStage * stageMul * diff;
    }

    // 保留给「按全局进度」的场合（结算核心换算、大招伤害），语义是「第几波累计」
    function prog() { return (stage - 1) * STAGE_WAVES + wave; }

    function nextWave() {
      // 主线：Boss 波还没结束（Boss 还挂着），不再往后推进，否则 wave 会越过 STAGE_WAVES。
      // 无尽：没有这个上限，波次一直往上加，每 6 波来一次 Boss
      if (mode === 'stage' && wave >= STAGE_WAVES) { waveTimer = 0.5; return; }
      var prevWave = wave;
      wave++;
      waveTimer = CFG.waveTime;
      waveKills = 0;
      spawnTimer = 0.4;
      var isBossWave = mode === 'endless' ? (wave % 5 === 0) : (wave === STAGE_WAVES);
      if (isBossWave) {
        // Boss 波：清掉小怪、出 Boss。场上已经有 Boss 没死时就不再叠一个
        var ea = enemies.active.slice();
        var hadBoss = false;
        for (var i = 0; i < ea.length; i++) {
          if (ea[i].isBoss) { hadBoss = true; continue; }
          burst(ea[i].x, ea[i].y, 8, 0, 0.7); enemies.release(ea[i]);
        }
        if (!hadBoss) { spawnBoss(); bossWaiting = 0; bossRetry = 1; }
      } else {
        sfx('wave', 0.8);
        // 开局预铺一批敌人：从四边刷出、朝玩家合围，进场速度给 1.45 倍，很快就能打上
        var pre = 3 + Math.min(4, wave);
        for (var p = 0; p < pre; p++) {
          var pe = spawnJelly(undefined, undefined, false);
          if (pe) { pe.spawnProt = 0; pe.vy *= 1.45; }
        }
      }

      // 清完一波给经验：不再是「一次弹两张卡」，一关 5 波 + 击杀经验 ≈ 升 12 级
      if (prevWave > 0) gainExp(14 + prevWave * 2);
    }

    /* ---------------- 关卡推进 ---------------- */
    // 一关一局：Boss 一死就是这一局赢了，直接走结算（不是接着打下一关）。
    // 连续推图会让一局变成 25 分钟，IAA 小游戏的单局必须压在 2–3 分钟。
    function stageClear() {
      // 通关额外奖励：先累加到本局收益里，统一由 gameOver 一次性入账，
      // 避免「stageClear 加一次、gameOver 又算一次」导致结算数字和实际余额对不上
      lastStageGain = 4 + stage * 2;
      lastClearBonus = lastStageGain;
      // 通关爆装备：一关掉 2 件，第 1 关也给 —— 开局就有东西可穿，前期靠装备而不是靠运气
      lastDrops = [];
      if (dungeon) {
        // 装备副本：3 件，属性与特性都是 ×1.25，综合强度压在「约 1.25 倍」
        for (var dk2 = 0; dk2 < 3; dk2++) {
          var dq2 = rollDungeonDrop(stage);
          // 第三件如果跟前两件同一套装，重掷几次——三张一模一样的卡看着像 bug
          if (dk2 === 2 && lastDrops.length === 2 && lastDrops[0].st >= 0 && lastDrops[0].st === lastDrops[1].st) {
            for (var rt2 = 0; rt2 < 6 && dq2.st === lastDrops[0].st; rt2++) dq2 = rollDungeonDrop(stage);
          }
          grantDrop(dq2);
          lastDrops.push(dq2);
        }
        lastDungeonNote = '装备副本 · 第 ' + stage + ' 关强化件突破';
        taskBump('dgEq');
        taskDgMark('eq', dungeon.tier);
        saveMeta();
      } else {
        for (var dk = 0; dk < 2; dk++) {
          var dr0 = rollDrop(stage);
          grantDrop(dr0);
          lastDrops.push(dr0);
        }
        var dgPrevEq = dgEqMaxOpen();
        if (stage + 1 > (meta.bestStage || 1)) meta.bestStage = Math.min(MAX_STAGE, stage + 1);
        meta.clearMax = Math.max(meta.clearMax || 0, Math.min(MAX_STAGE, stage));
        // 通关顺手把「刚解锁了什么副本」讲清楚：不然玩家根本不知道还有副本这套
        var dgUnlocked = [];
        if (dgEqMaxOpen() > dgPrevEq && dgEqMaxOpen() > 0) dgUnlocked.push('装备副本 · 第 ' + dgEqTierNo(dgEqMaxOpen()) + ' 关');
        if (dgUnlocked.length) {
          homeToast = { t: 3.6, gain: 0, txt: '新解锁　' + dgUnlocked.join('　/　') + '　▸ 主页下方可进' };
        }
        pickStage = Math.min(MAX_STAGE, stage + 1);   // 通过后主页默认指向下一关
        // 通关给抽奖票：这是长期目标层（典藏舰）唯一的来源，副本不给，避免刷副本两头赚
        meta.gachaTick = (meta.gachaTick || 0) + PULL_TICK_PER_STAGE;
        saveMeta();
      }
      sfx('wave', 1.2);
      shake = Math.max(shake, 10);
      for (var ri = 0; ri < 3; ri++) ring(player.x, player.y, 260 + ri * 200, 1);
      burst(player.x, player.y - 120, 34, 1, 1.8);
      gameOver(true);
    }

    // 割草肉鸽·包围圈：从屏幕四边随机一点刷怪，四面合围（不再只从顶上排队下来）
    function edgePos(margin, noBottom) {
      margin = margin || 60;
      var side = randInt(0, 3);
      // noBottom 只排除「脚下」那一边，剩下上/右/左三边等概率（原来连左边也一起排掉了）
      if (noBottom && side === 2) side = [0, 1, 3][randInt(0, 2)];
      /* 大地图：刷怪点贴着「当前视野」的四边外沿，而不是地图四边——
       * 否则玩家在地图中央时，怪要横穿半张图才追得上，屏幕里会空荡荡。
       * 视口取 viewW()/viewH() 而不是 W/H：W/H 只在 update 内部被临时改成视口，
       * 在别处调用时会拿到屏幕尺寸，右/下两侧的刷怪点就会掉进视野里。
       * 结果再夹回地图内，避免刷在地图边界外的死黑区。 */
      var m = margin, px, py;
      var vw = viewW(), vh = viewH();
      var lo = 60, hiX = worldW() - 60, hiY = worldH() - 60;
      if (side === 0) { px = camX + rand(60, vw - 60); py = camY - m; }
      else if (side === 1) { px = camX + vw + m; py = camY + rand(70, vh - 70); }
      else if (side === 2) { px = camX + rand(60, vw - 60); py = camY + vh + m; }
      else { px = camX - m; py = camY + rand(70, vh - 70); }
      return { x: clamp(px, lo, hiX), y: clamp(py, lo, hiY) };
    }

    function spawnJelly(x, y, small) {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'jelly'; e.isBoss = false;
      if (x === undefined || y === undefined) { var epj = edgePos(55, wave < 2); x = epj.x; y = epj.y; }   // 第 1 波不刷在脚底下，先给新人熟悉走位
      e.x = x; e.y = y;
      e.r = small ? 19 : 33;
      e.hp = e.maxHp = Math.round((small ? 2.5 : 4) * hpMul());
      // 追击速度只跟「关内波次」走。割草肉鸽里怪是从四面围上来的，
      // 速度压到比玩家慢一截，才有「边退边清、把怪遛成一条线」的割草节奏
      // ×1.35：横屏战斗视野拉开了，世界尺度比屏幕大一圈，速度同倍放大才保持原来的压迫节奏
      e.vy = ((small ? 105 : 78) + wave * 6 + (stage - 1) * 4) * 1.35;
      e.vx = rand(-40, 40);
      e.t = rand(0, TAU); e.seed = rand(0, TAU); e.flash = 0;
      // 水母是胶质体：怕雷（导电），冰打上去只是冻住不好切
      e.weak = 'arc'; e.resist = 'frost';
      e.spawnProt = 0.5;
      return e;
    }
    function spawnShrimp() {
      if (enemies.count() >= CFG.enemyCap) return;
      var eps = edgePos(70);
      var e = enemies.acquire();
      e.kind = 'shrimp'; e.isBoss = false;
      e.x = eps.x; e.y = eps.y;
      e.r = 30;
      e.hp = e.maxHp = Math.round(4 * hpMul());
      var tx = player.x + rand(-90, 90), ty = player.y + rand(-90, 90);
      var a = Math.atan2(ty - e.y, tx - e.x);
      var sp = (240 + wave * 30 + (stage - 1) * 10) * 1.35;
      e.vx = Math.cos(a) * sp; e.vy = Math.sin(a) * sp;
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      // 盲虾是硬甲：怕冰（脆化），物理子弹打上去会弹
      e.weak = 'frost'; e.resist = 'phys';
      e.spawnProt = 0.35;
      return e;
    }
    function spawnTube() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'tube'; e.isBoss = false;
      /* 管虫是定点炮台：从当前视野顶端沉到自己的射击高度（homeY），横跨整幅视野随机落位。
       * 大地图下必须挂相机算（旧版写死 x=140..W-140 / y=-70..-170 / homeY=120..300 是地图绝对坐标，
       * 玩家离开地图左上角后它在视野外永远打不到，还隔空朝玩家喷弹、白占怪物上限） */
      var vwt = viewW(), vht = viewH();
      e.x = clamp(camX + rand(140, vwt - 140), 80, Math.max(80, worldW() - 80));
      e.homeY = clamp(camY + rand(vht * 0.10, vht * 0.26), 100, Math.max(100, worldH() - 100));
      e.y = e.homeY - rand(190, 400);
      e.r = 40;
      e.hp = e.maxHp = Math.round((9 + wave * 0.8 + (stage - 1) * 1.4) * hpMul());
      e.vx = 0; e.vy = 130;
      e.fireT = rand(0.6, 1.6); e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      // 管虫是有机软体：怕火，冰对它是隔靴搔痒
      e.weak = 'flame'; e.resist = 'frost';
      e.spawnProt = 0.6;
      return e;
    }
    // 幽光鳐：从任意一边俯冲直取玩家，快、脆、一晃而过
    function spawnRay() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'ray'; e.isBoss = false;
      var epr = edgePos(70);
      e.x = epr.x; e.y = epr.y;
      e.r = 26;
      e.hp = e.maxHp = Math.round(4 * hpMul());
      var ar = Math.atan2(player.y - e.y + rand(-70, 70), player.x - e.x + rand(-70, 70));
      var spr = (240 + wave * 14 + (stage - 1) * 8) * 1.35;
      e.vx = Math.cos(ar) * spr; e.vy = Math.sin(ar) * spr;
      e.dir = e.vx >= 0 ? 1 : -1;
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'flame'; e.resist = 'frost';
      e.spawnProt = 0.35;
      return e;
    }

    // 灯笼蟹：从任意一边爬向玩家，壳硬、钳子上挂两盏灯，贴脸撞人
    function spawnCrab() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'crab'; e.isBoss = false;
      var epc = edgePos(74);
      e.x = epc.x; e.y = epc.y;
      e.r = 38;
      e.hp = e.maxHp = Math.round(10 * hpMul() * (1 + (stage - 1) * 0.09));
      var spc = (76 + wave * 6 + (stage - 1) * 3) * 1.35;
      var ac = Math.atan2(player.y - e.y, player.x - e.x);
      e.vx = Math.cos(ac) * spc; e.vy = Math.sin(ac) * spc;
      e.dir = e.vx >= 0 ? 1 : -1;
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'frost'; e.resist = 'phys';
      e.spawnProt = 0.5;
      return e;
    }

    // 棘球：从任意一边慢悠悠滚向玩家，一身刺，血厚，挡在弹道中间很讨厌
    function spawnUrchin() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'urchin'; e.isBoss = false;
      var epu = edgePos(60);
      e.x = epu.x; e.y = epu.y;
      e.r = 30;
      e.hp = e.maxHp = Math.round(7 * hpMul());
      var spu = (62 + wave * 5 + (stage - 1) * 4) * 1.35;
      var au = Math.atan2(player.y - e.y, player.x - e.x);
      e.vx = Math.cos(au) * spu; e.vy = Math.sin(au) * spu;
      e.spin = rand(0, TAU);
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'arc'; e.resist = 'flame';
      e.spawnProt = 0.4;
      return e;
    }

    /* ---------------- 大地图新增的三只怪 ----------------
     * 地图拉大之后，光靠「改速度改血量」会腻：必须有三种完全不同的应对方式。
     *   电鳗  = 快，靠「预判冲刺」逼你横向拉扯（冲刺前会蓄电发亮，看得见）
     *   海蛇  = 长，头追人身子拖一长条，正面打头，绕后容易被尾巴扫
     *   巨蚌  = 慢，定点不追，隔几秒吐一颗珍珠，落地开成三发交叉弹
     * ---------------------------------------------------------- */

    // 电鳗：细长高速，蓄力 0.7 秒后对着玩家猛冲一段，冲完软一会儿
    function spawnEel() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'eel'; e.isBoss = false;
      var epe = edgePos(80);
      e.x = epe.x; e.y = epe.y;
      e.r = 24;
      e.hp = e.maxHp = Math.round(6 * hpMul() * (1 + (stage - 1) * 0.07));
      e.baseSpd = (120 + wave * 8 + (stage - 1) * 6) * 1.35;
      var ae = Math.atan2(player.y - e.y, player.x - e.x);
      e.vx = Math.cos(ae) * e.baseSpd; e.vy = Math.sin(ae) * e.baseSpd;
      e.dir = e.vx >= 0 ? 1 : -1;
      e.dashT = rand(0.8, 2.0);   // 下一次冲刺倒计时
      e.dash = 0;                 // >0 = 正在冲刺
      e.charge = 0;               // >0 = 蓄力中（画面上会冒电弧）
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'frost'; e.resist = 'arc';
      e.spawnProt = 0.35;
      return e;
    }

    // 海蛇：分节身体。头追玩家，身节按历史轨迹跟随（数组存在 e.segs）
    function spawnSerpent() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'serpent'; e.isBoss = false;
      var eps = edgePos(90);
      e.x = eps.x; e.y = eps.y;
      e.r = 30;
      e.hp = e.maxHp = Math.round(13 * hpMul() * (1 + (stage - 1) * 0.08));
      e.segN = 5 + Math.min(4, Math.floor(wave / 3));
      e.segs = [];
      for (var si = 0; si < e.segN; si++) e.segs.push({ x: e.x, y: e.y + si * 26 });
      e.baseSpd = (88 + wave * 6 + (stage - 1) * 4) * 1.35;
      e.dir = 1;
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'arc'; e.resist = 'frost';
      e.spawnProt = 0.6;
      return e;
    }

    // 巨蚌：定点悬浮，隔几秒吐一颗珍珠；越打越开，开到底就一轮散射
    function spawnClam() {
      if (enemies.count() >= CFG.enemyCap) return;
      var e = enemies.acquire();
      e.kind = 'clam'; e.isBoss = false;
      var epk = edgePos(110);
      e.x = epk.x; e.y = epk.y;
      e.r = 40;
      e.hp = e.maxHp = Math.round(22 * hpMul() * (1 + (stage - 1) * 0.10));
      // 贴到视野边缘就停住（不追人，靠弹幕封锁）
      var dxk = player.x - e.x, dyk = player.y - e.y;
      var dk = Math.sqrt(dxk * dxk + dyk * dyk) || 1;
      e.vx = dxk / dk * 90; e.vy = dyk / dk * 90;
      e.stopAt = 300;            // 距玩家还有这么远就驻停
      e.fireT = rand(1.2, 2.2);
      e.open = 0;                // 蚌壳开合 0..1
      e.dir = e.vx >= 0 ? 1 : -1;
      e.t = 0; e.seed = rand(0, TAU); e.flash = 0;
      e.weak = 'flame'; e.resist = 'phys';
      e.spawnProt = 0.8;
      return e;
    }

    /* ---------------- Boss 阵容 ----------------
     * 五只 Boss 轮着上：主线每 5 关换一只，无尽每 5 波也按这个顺序轮。
     * 每只的弹幕手感都不同：巨口是「扇形帘」，蟹王是「双钳交替 + 中央光柱」，
     * 母舰是「整圈脉冲」，要塞是「双炮塔反向扫 + 弹幕墙」，棘轮王是「刺尖放射」。
     * ---------------------------------------------------------- */
    var BOSSES = [
      { id: 'leviathan', name: '深海巨口', r: 150, hp: 1.00, y: 330 },
      { id: 'crabking', name: '铁钳蟹王', r: 158, hp: 1.08, y: 340 },
      { id: 'lantern', name: '幽灯母舰', r: 152, hp: 1.14, y: 336 },
      { id: 'wreck', name: '沉船要塞', r: 160, hp: 1.22, y: 342 },
      { id: 'urchinking', name: '棘轮君王', r: 154, hp: 1.30, y: 366 }
    ];

    function spawnBoss(hpScale) {
      var e = enemies.acquire();
      var bi = mode === 'endless'
        ? Math.floor((wave - 1) / 5) % BOSSES.length
        : Math.floor((stage - 1) / 5) % BOSSES.length;
      var bp = BOSSES[bi];
      e.kind = 'boss'; e.isBoss = true;
      e.bossType = bi; e.bossName = bp.name; e.bossY = bp.y || 336;
      // 从视野顶端外进入，横向落在视野中央（大地图：不再用地图绝对坐标，否则玩家跑开就打不到）
      e.x = camX + W / 2; e.y = camY - 220;
      e.r = bp.r;
      // Boss 以前只活 1-3 秒（同级小怪血 ×2 的水平），玩家根本来不及看弹幕编排，
      // 「第 5 波精英」名不副实。这里把 Boss 单独拉到「一条独立血条」的量级：
      // 浅关约 3.5 倍（裸装 6-8 秒，不拖新手），深关一路涨到 8 倍（满配 2-4 秒秒杀、中配 8-12 秒硬扛）。
      var bossMul = stage <= 2 ? 3.4 : Math.min(12.5, 3.9 + (stage - 3) * 0.80);
      e.maxHp = e.hp = (60 + wave * 12) * hpMul() * (1 + (stage - 1) * 0.30) * (hpScale || 1) * bp.hp * bossMul;
      e.vx = 0; e.vy = 0;
      e.phase = 0; e.phaseT = 0; e.fireT = 0.3; e.t = 0; e.flash = 0;
      // Boss 的抗性跟着这一关的弱点走：这一关弱点是什么，它就不吃什么。
      // 玩家要么换元素打，要么靠纯数值硬压——两条路都成立，才有策略味
      e.weak = stageWeak === 'phys' ? 'arc' : stageWeak;
      e.resist = stageWeak;
      e.spiralA = 0;          // 螺旋弹幕的当前臂角
      e.burstT = 1.2;         // 下一次环形爆发 / 弹幕墙的倒计时
      e.chargeT = 0;          // 蓄力（渲染预警用）
      e.aimT = 0.9;           // 下一次瞄准点射
      e.clawT = 0.6;          // 蟹王：钳子交替节奏
      e.beamT = 2.0;          // 蟹王：中央光柱
      e.side = 1;             // 蟹王：当前轮到哪只钳
      e.pulseT = 1.6;         // 母舰：整圈脉冲
      e.turretA = 0;          // 要塞：炮塔旋转角
      e.spikeT = 1.8;         // 棘轮：刺尖放射
      e.spin = 0;             // 棘轮：自转角
      bossAlive = true;
      sfx('boss');
      shake = 10;
    }

    /* ------------------------------------------------------------------ *
     * 射击 / 过载
     * ------------------------------------------------------------------ */
    // 自动索敌：找最近的、已经进画面、并且进了射程的敌人。
    // 射程限制不是为了「别打到」，是为了「让怪压下来再打」：
    // 原来全屏秒锁，怪刚冒头就被光矛钉死在最上面一行，屏幕中段永远是空的——
    // 玩家看到的不是「撕开怪群」，是「对着空气开火」
    var AUTO_RANGE = 900;

    /* ---------------- 元素克制 ----------------
     * 四元素：物理 / 火 / 冰 / 雷。每只怪有自己的弱点和抗性，每一关还有一个「弱点元素」。
     * 流派天然对应元素：灼烧=火、低温=冰、电弧=雷、其余=物理。
     * 玩家在准备界面能看到每关弱点，局内 HUD 常驻显示——这就是「换一套打法」的钩子。
     * ---------------------------------------------------------- */
    var ELEMS = {
      phys: { name: '物理', col: 'rgba(210,240,255,' },
      flame: { name: '火', col: 'rgba(255,150,90,' },
      frost: { name: '冰', col: 'rgba(150,220,255,' },
      arc: { name: '雷', col: 'rgba(150,180,255,' }
    };
    var ELEM_ORDER = ['phys', 'flame', 'frost', 'arc'];
    var stageWeak = 'phys';
    function pickStageWeak(st) { return ELEM_ORDER[(st - 1) % ELEM_ORDER.length]; }
    // 主炮吃哪个元素：由当前等级最高的「元素流派」决定。
    // 点了灼烧，主炮就变成火弹；点了电弧，主炮带雷。这样元素克制不是一张孤立的表，
    // 而是「你这局的构筑正在改变你打怪的方式」，怪物头顶也会直接显示弱点色
    function mainElem() {
      var best = 'phys', bl = 0;
      if (lv.flame > bl) { best = 'flame'; bl = lv.flame; }
      if (lv.frost > bl) { best = 'frost'; bl = lv.frost; }
      if (lv.arc > bl) { best = 'arc'; bl = lv.arc; }
      return best;
    }
    function nearestEnemy() {
      var ea = enemies.active, best = null, bd = AUTO_RANGE * AUTO_RANGE;
      for (var i = 0; i < ea.length; i++) {
        var e = ea[i];
        if (!e._active) continue;
        var dx = e.x - player.x, dy = e.y - player.y;
        var d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = e; }
      }
      return best;
    }

    // 追踪 5 级的第二个目标：取「排除主目标后」最近的敌人
    function secondEnemy(skip) {
      var ea = enemies.active, best = null, bd = AUTO_RANGE * AUTO_RANGE;
      for (var i = 0; i < ea.length; i++) {
        var e = ea[i];
        if (!e._active || e === skip) continue;
        var dx = e.x - player.x, dy = e.y - player.y;
        var d = dx * dx + dy * dy;
        if (d < bd) { bd = d; best = e; }
      }
      return best;
    }

    function fireVolley() {
      var ov = player.overloadT > 0;
      var frz = frenzyT > 0;
      // 基础就是双发：一发子弹在屏幕上太单薄，看着不像在开火
      // 「弹道」卡直接加发数（最多叠到 4 发），升级后屏幕上瞬间多出两条弹流
      var baseCount = 2 + Math.min(8, lv.shard) + Math.min(4, extraShots);
      // 疾风 6 件：疾风态里再多两发，屏幕直接拉成一片金线
      var count = baseCount + ((setFx.wind >= 6 && setWindT > 0) ? 2 : 0);
      var dmg = CFG.bulletDmg * gDmg * (ov ? CFG.overloadDmgMul : 1) * (frz ? 3 * ultDmgMul : 1) * (1 + meltBonus);
      var r = 9 * gPierce * (1 + eqPct('bullet')) * (ov ? CFG.overloadR : 1) * (frz ? 1.8 : 1);
      if (lv.shard >= 4) r *= 1.16;   // 光刺 4 级：每发更粗，擦边更好中
      // 全向开火：朝最近的敌人打。只往上打的话，侧面的敌人根本碰不到，
      // 玩家只能靠躲——那就不是割草了。
      // 每一轮齐射都直接取「当前最近敌人」的角度，不等枪口慢慢转：
      // 枪口转向只是观感，弹道必须指哪打哪，不然斜后方的怪永远打不中。
      var tgt = nearestEnemy();
      // 追踪 3 级·质变：这一轮所有子弹锁同一个目标集火；5 级再分一半去咬第二个目标
      var focusA = (lv.seek >= 3 && tgt) ? tgt : null;
      var focusB = (lv.seek >= 5 && tgt) ? secondEnemy(tgt) : null;
      var baseA = tgt ? Math.atan2(tgt.y - player.y, tgt.x - player.x) : aimA;
      var fan = baseCount > 3 ? 0.14 : 0.11;
      var hng = lv.seek;

      /* --- 弹道性格：所有舰都是「一条起步、靠卡往上叠」，枪种只改散布与手感 --- */
      // 弹道条数有两个来源，叠在一起：
      //   ① 光刺：Lv1 双发 → Lv2 三发 → Lv3 四发 → Lv4 六发 → Lv5 七发环射
      //   ② 「弹道」通用卡：每张 +1 条，最多 +4
      var laneCards = lv.shard >= 5 ? Math.min(11, 6 + (lv.shard - 5)) : (lv.shard >= 4 ? 5 : Math.min(3, lv.shard));
      var extraLane = Math.min(4, extraShots);
      var windAdd = (setFx.wind >= 6 && setWindT > 0) ? 2 : 0;
      var laneCount = 1 + laneCards + extraLane + windAdd;
      if (laneCount > 14) laneCount = 14;
      if (shipGun === 'spread') {
        // 猎杀者：多弹道时排得极密，形成一片往前推的幕（不是散弹枪那种大扇面）
        count = laneCount;
        fan = 0.05;
        dmg *= (baseCount + 3 + windAdd) / laneCount * 0.52;
      } else if (shipGun === 'homing') {
        // 灯鲸：液滴追踪弹，角度收窄、靠拐弯咬怪
        count = laneCount;
        hng = Math.max(1.4, lv.seek);
        dmg *= (Math.max(2, Math.round(baseCount * 0.7)) + windAdd) / laneCount * 1.30;
      } else if (shipGun === 'heavy') {
        // 巨口：本来就是单发重弹，卡不加发数、只把伤害压进这一发
        count = 1;
        dmg *= (baseCount + windAdd) * 1.05;
        r *= 2.3;
        fan = 0;
      } else if (shipGun === 'beam') {
        // 深渊：直射照旧，另外有一条常驻切割光束（在 update 里结算）
        count = laneCount;
        dmg *= (baseCount + windAdd) / laneCount * 1.08;
      } else {
        // 初始舰：一条起步，每张「弹道」卡多一条
        count = laneCount;
        dmg *= (baseCount + windAdd) / laneCount;
      }

      var angs = [];
      if (lv.shard >= 5 && shipGun !== 'heavy') {
        // 光刺 5 级·七发环射：围着机体一圈铺开，但每一发都优先对准自己那一段里的敌人，
        // 否则七条弹道全打空、伤害散成一片，反而比扇形更慢
        for (var ri2 = 0; ri2 < count; ri2++) {
          var ang0 = baseA + TAU * ri2 / count;
          var bestA2 = baseA, bestD2 = 1e9;   // 这一段没敌人就归拢到最近目标，别白白打空
          var ea4 = enemies.active;
          for (var rj = 0; rj < ea4.length; rj++) {
            var re = ea4[rj];
            if (!re._active) continue;
            var ra2 = Math.atan2(re.y - player.y, re.x - player.x);
            var da2 = Math.abs(Math.atan2(Math.sin(ra2 - ang0), Math.cos(ra2 - ang0)));
            if (da2 > 0.85) continue;
            var rd2 = dist2(re.x, re.y, player.x, player.y);
            if (rd2 < bestD2) { bestD2 = rd2; bestA2 = ra2; }
          }
          angs.push(bestA2);
        }
      } else {
        for (var ci2 = 0; ci2 < count; ci2++) {
          angs.push(baseA + (count > 1 ? (ci2 - (count - 1) / 2) * fan : 0));
        }
      }

      for (var i = 0; i < count; i++) {
        var b = bullets.acquire();
        var a = angs[i];
        b.x = player.x + Math.cos(a) * 46;
        b.y = player.y + Math.sin(a) * 46;
        b.vx = Math.cos(a) * CFG.bulletSpeed;
        b.vy = Math.sin(a) * CFG.bulletSpeed;
        b.r = r;
        b.dmg = dmg;
        b.ov = ov;
        b.frz = frz;                 // 狂化期弹体是金色，一眼能看出在无敌
        b.homing = hng;              // 0 = 不追踪，>0 = 追踪强度
        b.focus = (focusB && i >= Math.ceil(count / 2)) ? focusB : focusA;   // 3 级起锁同一目标
        b.gun = shipGun;             // 弹体造型按飞船分
        b.ship = meta.ship;          // 同枪种不同舰（典藏）也要能换弹体
        b.big = shipGun === 'heavy'; // 重弹：命中塌陷一圈
        b.pierceLeft = pierceNum + (hasFuse('fu_beampierce') ? 1 : 0);   // 融合·千针贯穿：再多穿一个
        b.elem = mainElem();         // 主炮元素跟着当前最强的元素流派走
        b.t = 0;
      }
      lastVolleyN = count;
      lastVolleyDmg = dmg;
      shake = Math.max(shake, ov ? 6 : (frz ? 5 : 2));
      if (Math.random() < 0.6) burst(player.x, player.y - 58, 2, frz ? 2 : 1, 0.35);
      sfx(ov || frz ? 'fireCharged' : 'fire');
    }

    // 击杀攒能量，满槽触发过载（割草爽点：屏幕被自己的火力填满）
    function gainEnergy(n) {
      if (player.overloadT > 0) return;
      player.energy += n * gEnergy;
      if (player.energy >= CFG.energyMax) {
        player.energy = 0;
        player.overloadT = CFG.overloadTime * gOver;
        sfx('killBig', 1.1);
        shake = 16;
        ring(player.x, player.y, 150, 0);
        burst(player.x, player.y, 26, 2, 1.6);
      }
    }

    /* ---------------- 终极技能：充能 + 释放 ---------------- */
    function ultNeedNow() {
      // 充能需求由飞船（深渊号 -20%）和「深渊共鸣」卡共同缩放
      return Math.max(1, ULT_NEED * ultNeedMul);
    }
    function ultReady() { return ultCharge >= ultNeedNow() - 0.001; }
    // 右下角按钮的点击范围（含外圈），按下即释放，不再自动施放
    function ultBtnRect() {
      // 横屏按钮视觉缩到 0.72（约 Ø66 + 外环），点击范围同步收到 84×84，中心不变
      return { x: W * 0.90 - 42, y: H - 86 - 42, w: 84, h: 84 };
    }

    function chargeUlt(n) {
      if (ultFx > 0) return;            // 刚放完的余波里不再攒，避免连环放
      if (ultReady()) return;           // 满了就停住，等玩家自己点
      var need = ultNeedNow();
      var before = ultCharge;
      ultCharge = Math.min(need, ultCharge + n);
      // 刚好充满：给一声提示 + 按钮爆一圈光，告诉玩家「现在可以点了」
      if (before < need && ultCharge >= need) {
        sfx('wave', 0.95);
        ultBtnFlash = Math.max(ultBtnFlash, 0.4);
      }
    }

    /* 大招里打出去的实体弹：跟主炮共用 bullets 池，所以碰撞/命中反馈都现成 */
    function spawnUltShot(gun, a, spd, dmg2, rad, fromCenter) {
      var b = bullets.acquire();
      var off = fromCenter ? 0 : 52;
      b.x = player.x + Math.cos(a) * off;
      b.y = player.y + Math.sin(a) * off;
      b.vx = Math.cos(a) * spd;
      b.vy = Math.sin(a) * spd;
      b.r = rad;
      b.dmg = dmg2;
      b.ov = false; b.frz = false;
      b.homing = gun === 'ultIce' ? 0.6 : (gun === 'ultMaw' ? 0.9 : 0);
      b.focus = null;   // 大招弹不继承主炮的集火目标，否则池复用时会被旧目标带偏
      b.gun = gun;
      b.ship = meta.ship;
      b.big = false;
      b.pierceLeft = gun === 'ultShell' ? 2 : (gun === 'ultMaw' ? 6 : 0);
      b.elem = gun === 'ultIce' ? 'frost' : (gun === 'ultMaw' ? 'flame' : (gun === 'ultPulse' ? 'arc' : 'flame'));
      b.t = 0;
      b.ult = true;
      return b;
    }

    /* 大招的元素附着：选了减速（霜）就多一排寒冰锥，火流派吐重炮弹，雷流派甩电弧 */
    function ultElemVolley() {
      var el = mainElem();
      var d0 = (9 + prog() * 1.8) * ultDmgMul;
      if (el === 'frost') {
        for (var i = 0; i < 5; i++) spawnUltShot('ultIce', -Math.PI / 2 + (i - 2) * 0.26, 820, d0, 24);
        for (var j = 0; j < 3; j++) ring(player.x, player.y, 120 + j * 90, 0);
      } else if (el === 'flame') {
        for (var i2 = 0; i2 < 3; i2++) spawnUltShot('ultShell', -Math.PI / 2 + (i2 - 1) * 0.20, 1200, d0 * 1.7, 30);
      } else if (el === 'arc') {
        for (var i3 = 0; i3 < 4; i3++) spawnUltShot('ultBolt', -Math.PI / 2 + (i3 - 1.5) * 0.22, 900, d0 * 1.1, 20);
        var et = nearestEnemy();
        if (et) {
          setUltT = Math.max(setUltT, 6 * ultDurMul);
          setArcT = 0.25;
        }
      }
    }

    /* 猎食编队：两翼各三发围猎刃，交叉封住上半屏（左右对称的扇形网） */
    function ultHuntNet(d0) {
      for (var i = 0; i < 3; i++) {
        var f = 0.30 + i * 0.26;
        spawnUltShot('ultHowl', -Math.PI / 2 - f, 780, d0 * 1.25, 26);
        spawnUltShot('ultHowl', -Math.PI / 2 + f, 780, d0 * 1.25, 26);
      }
      for (var r = 0; r < 2; r++) ring(player.x, player.y, 190 + r * 150, 1);
    }

    /* 灯笼鱼群：一圈声呐脉冲四散，贴图是小光点，靠数量读出「声波铺开」 */
    function ultSonarPulse(d0) {
      var n = 16;
      for (var i = 0; i < n; i++) {
        spawnUltShot('ultPulse', i * TAU / n + 0.1, 640, d0 * 0.9, 24, true);
      }
      for (var r = 0; r < 3; r++) ring(player.x, player.y, 150 + r * 120, 2);
      burst(player.x, player.y, 26, 2, 1.2);
    }

    /* 吞噬风暴：一颗巨大吞噬球慢慢压出去，穿透一串小怪（慢但很重） */
    function ultMawOrb(d0) {
      var t = nearestEnemy();
      var a = t ? Math.atan2(t.y - player.y, t.x - player.x) : -Math.PI / 2;
      spawnUltShot('ultMaw', a, 520, d0 * 3.2, 58, true);
      for (var r = 0; r < 3; r++) ring(player.x, player.y - 120, 190 + r * 110, 2);
    }

    /* 深渊裂空的一刀：上半屏全体吃一记横斩，刃线从舰体往上扫。
       wholeScreen=true 时连下半屏一起切（超典藏的三连斩用这个口径） */
    function ultRiftSlash(wholeScreen) {
      var dmg = (34 + prog() * 6.5) * ultDmgMul;
      var se = enemies.active.slice();
      for (var i = 0; i < se.length; i++) {
        var we = se[i];
        if (!we._active) continue;
        if (!wholeScreen && we.y > player.y - 30) continue;
        damageEnemy(we, dmg, player.x, player.y, true);
      }
      ultSweepT = 0.55;
      ultSweepY = player.y - 40;
      ring(player.x, player.y - 220, 320, 1);
    }

    /* 星穹·星陨天幕：按当前敌群的位置落一圈陨星，正中再补一颗大的 */
    function ultStarfall(d0) {
      var ea = enemies.active.slice();
      // 视野尺寸一律走 viewW()/viewH()：fireUlt 有时在 update 之外被触发（自动战斗/测试），
      // 那时 W/H 还是屏幕尺寸，直接读会把落点算到画面外
      var vw = viewW(), vh = viewH();
      /* 大地图一屏比原来宽一倍多，12 颗铺不满：按视野面积补几颗（最多 +3），
       * 只补「覆盖面」不补强度——再往上加会盖过深渊意志的单发强度 */
      var mn = 12 + Math.round(clamp((vw * vh) / 650000 - 1, 0, 1) * 3);
      for (var i = 0; i < mn; i++) {
        // 前十来颗砸敌群，剩下的铺到战场中段：整屏都在下火雨，才像「天幕」
        var t = (ea.length && i < mn - 4) ? ea[randInt(0, ea.length - 1)] : null;
        if (t && !t._active) t = null;
        /* 世界坐标都挂相机：陨星要落在「玩家看得见的这片」上，否则会砸到地图左上角的空海里 */
        var tx = t ? t.x : camX + rand(90, vw - 90);
        var ty = t ? clamp(t.y, camY + 100, camY + vh * 0.86) : camY + rand(260, vh * 0.84);
        ultMeteors.push({
          x: clamp(tx + rand(-28, 28), camX + 56, camX + vw - 56),
          y: camY - 120 - rand(0, 260),
          vy: 980 + rand(0, 240),
          ty: ty, r: 96 + rand(0, 30), pow: d0, main: false
        });
      }
      var core = null;
      for (var bi = 0; bi < ea.length; bi++) if (ea[bi]._active && ea[bi].isBoss) { core = ea[bi]; break; }
      if (!core) core = nearestEnemy();
      ultMeteors.push({
        x: core ? core.x : camX + vw / 2,
        y: camY - 900,
        vy: 760,
        ty: core ? clamp(core.y, camY + 120, camY + vh * 0.72) : camY + vh * 0.45,
        r: 168, pow: d0 * 3.4, main: true
      });
      for (var r0 = 0; r0 < 3; r0++) ring(player.x, player.y - 200, 260 + r0 * 180, 1);
      burst(player.x, player.y - 220, 24, 1, 1.5);
      shake = Math.max(shake, 12);
    }

    function updateUltMeteors(dt) {
      for (var i = ultMeteors.length - 1; i >= 0; i--) {
        var m = ultMeteors[i];
        m.y += m.vy * dt;
        if (m.y >= m.ty) {
          // 落地：一圈冲击 + 点燃一片
          ring(m.x, m.ty, m.r * 1.5, 1);
          burst(m.x, m.ty, m.main ? 26 : 14, 1, m.main ? 1.8 : 1.2);
          skillSpark(m.x, m.ty, m.main ? 18 : 10, 'rgba(255,200,120,', m.main ? 520 : 300, 5.2, 0.5, 0);
          fireAround(m.x, m.ty, m.r * 0.9);
          var ea = enemies.active.slice();
          for (var j = 0; j < ea.length; j++) {
            var e = ea[j];
            if (!e._active) continue;
            if (dist2(m.x, m.ty, e.x, e.y) <= m.r * m.r) {
              damageEnemy(e, m.pow * (m.main ? 1.7 : 1), m.x, m.ty, true, 'flame');
            }
          }
          if (m.main) {
            for (var r1 = 0; r1 < 4; r1++) ring(m.x, m.ty, 140 + r1 * 120, 1);
            shake = Math.max(shake, 22);
            hitStop = Math.max(hitStop, 0.08);
            sfx('killBig', 1.0);
          }
          ultMeteors.splice(i, 1);
        }
      }
    }

    /* 永潮·永潮淹没：三道潮墙贴着屏幕从下往上推，墙过之处清怪也清弹 */
    // 大地图：潮墙必须挂在「当前视野」上 —— 原来写死 y = H+120（地图绝对坐标），
    // 玩家不在世界最上方时，三道墙全从地图顶部往上跑，屏幕里根本看不见也打不到人
    function ultTideWall(d0) {
      ultWaves.length = 0;
      var yBase = camY + viewH() + 120;
      for (var i = 0; i < 3; i++) {
        ultWaves.push({ y: yBase + i * 190, yStop: camY - 220, pow: d0, hit: [] });
      }
      for (var r = 0; r < 4; r++) ring(player.x, player.y, 240 + r * 160, 2);
      burst(player.x, player.y, 26, 2, 1.4);
      shake = Math.max(shake, 10);
    }

    function updateUltWaves(dt) {
      for (var i = ultWaves.length - 1; i >= 0; i--) {
        var w = ultWaves[i];
        w.y -= 1020 * dt;
        // 墙推过的敌弹直接清掉：这也是「守住这一关」的一部分
        var eb = eBullets.active;
        for (var bi = eb.length - 1; bi >= 0; bi--) {
          if (Math.abs(eb[bi].y - w.y) < 150) eBullets.release(eb[bi]);
        }
        var ea = enemies.active;
        for (var j = 0; j < ea.length; j++) {
          var e = ea[j];
          if (!e._active || e.y < 0) continue;
          if (Math.abs(e.y - w.y) > 135) continue;
          var already = false;
          for (var h = 0; h < w.hit.length; h++) if (w.hit[h] === e) already = true;
          if (already) continue;
          w.hit.push(e);
          damageEnemy(e, w.pow, e.x, w.y, true, 'frost');
          if (!e.isBoss) e.y -= 26;   // 潮头把怪往上顶一点，形成「被水推着走」的观感
        }
        if (w.y < w.yStop) ultWaves.splice(i, 1);
      }
    }

    /* 深渊意志·虚空坍缩：黑洞吸满屏 2 秒，坍缩后全屏引爆，再反吐一圈碎星 */
    function ultVoidCollapse(d0) {
      ultVoidDur = 2.4 * ultDurMul;
      ultVoidT = ultVoidDur;
      ultVoidX = player.x;
      ultVoidY = clamp(player.y - 430, camY + 320, camY + viewH() * 0.58);   // viewH()：点按钮释放时 H 还是屏幕尺寸，算出来的落点会压在视野最上沿
      ultVoidPow = d0;
      ultVoidTick = 0;
      ultVoidBoom = false;
      ring(player.x, player.y - 120, 360, 2);
      burst(ultVoidX, ultVoidY, 34, 2, 1.8);
      shake = Math.max(shake, 16);
    }

    function updateUltVoid(dt) {
      if (ultVoidT > 0) {
        ultVoidT -= dt;
        // 吸弹：整屏敌弹都往中心走，碰到中心就消失并换一点能量
        var eb = eBullets.active;
        for (var bi = eb.length - 1; bi >= 0; bi--) {
          var b = eb[bi];
          var bx = ultVoidX - b.x, by = ultVoidY - b.y;
          var bd = Math.sqrt(bx * bx + by * by) || 1;
          b.x += bx / bd * 520 * dt;
          b.y += by / bd * 520 * dt;
          if (bd < 90) {
            eBullets.release(b);
            if (player.overloadT <= 0) gainEnergy(1.2);
          }
        }
        // 吸怪：整屏都往中心拽，Boss 只吃三成力度
        var ea = enemies.active;
        for (var j = 0; j < ea.length; j++) {
          var e = ea[j];
          if (!e._active || e.y < 0) continue;
          var dx = ultVoidX - e.x, dy = ultVoidY - e.y;
          var dd = Math.sqrt(dx * dx + dy * dy) || 1;
          var pull = (e.isBoss ? 70 : 280) * dt;
          e.x += dx / dd * pull;
          e.y += dy / dd * pull;
        }
        // 持续绞杀
        ultVoidTick -= dt;
        if (ultVoidTick <= 0) {
          ultVoidTick = 0.18;
          for (var j2 = 0; j2 < ea.length; j2++) {
            var e2 = ea[j2];
            if (!e2._active) continue;
            if (dist2(ultVoidX, ultVoidY, e2.x, e2.y) <= 520 * 520) {
              damageEnemy(e2, ultVoidPow, ultVoidX, ultVoidY, true);
            }
          }
        }
      }
      if (ultVoidT <= 0 && !ultVoidBoom) {
        ultVoidBoom = true;
        // 坍缩引爆：整屏吃一发，再向外反吐一圈虚空碎星
        var dmg = (70 + prog() * 14) * ultDmgMul;
        var all = enemies.active.slice();
        for (var k = 0; k < all.length; k++) {
          if (!all[k]._active) continue;
          damageEnemy(all[k], all[k].isBoss ? dmg * 0.8 : dmg, ultVoidX, ultVoidY, true);
        }
        for (var r = 0; r < 5; r++) ring(ultVoidX, ultVoidY, 180 + r * 190, 2);
        burst(ultVoidX, ultVoidY, 52, 2, 2.4);
        skillSpark(ultVoidX, ultVoidY, 26, 'rgba(205,150,255,', 700, 6.4, 0.6, 0);
        shake = Math.max(shake, 26);
        hitStop = Math.max(hitStop, 0.12);
        sfx('killBig', 1.2);
        for (var s = 0; s < 16; s++) {
          spawnUltShot('ultMaw', s * TAU / 16, 860, (5 + prog()) * ultDmgMul * 0.8, 16, true);
        }
      }
    }

    function fireUlt() {
      ultCharge = 0;
      ultFx = 1;
      ultBtnFlash = 0.55;
      shake = Math.max(shake, 18);
      hitStop = 0.10;
      // 大招起手：一次满档镜头冲击 + 0.25 秒子弹时间，按下就有回响
      shockPunch(0.9, '255,240,210');
      slowT = Math.max(slowT, 0.25);
      slowAmt = 0.5;
      sfx('killBig', 1.2);
      var shU = shipNow();

      if (ultType === 0) {
        // 潮汐裂阵（深潜者）：召三架潮汐卫环绕 9 秒，同时上半屏吃一发冲击
        // 这一招不带激光，靠「下半屏直接裂开 + 上半屏重击推退」立住强度
        var d0 = (14 + prog() * 2.8) * ultDmgMul;
        var ea = enemies.active.slice();
        for (var ui = 0; ui < ea.length; ui++) {
          var ue = ea[ui];
          if (!ue._active) continue;
          if (ue.y > camY + viewH() * 0.45 * ultDurMul) damageEnemy(ue, ue.hp + 1, player.x, player.y, true);
          else {
            damageEnemy(ue, d0, player.x, player.y, true);
            // 裂阵的第二层：没被裂开的那半屏被潮头推退并冻慢，给三卫腾出输出时间
            if (!ue.isBoss) {
              ue.y -= 70;
              ue.slowT = Math.max(ue.slowT || 0, 2.0 * ultDurMul);
              ue.slowF = Math.max(ue.slowF || 0, 0.45);
            }
          }
        }
        for (var ri = 0; ri < 4; ri++) ring(player.x, player.y, 380 + ri * 260, ri % 2);
        burst(player.x, player.y - 200, 40, 0, 2.0);
        for (var si = 0; si < 3; si++) spawnSummon(0, -Math.PI / 2 + si * TAU / 3, 118, 9 * ultDurMul);
        popText(player.x, player.y - 150, '潮汐裂阵', 1, 44);
      } else if (ultType === 1) {
        // 猎食编队：两架猎犬贴两侧追射，机体同时狂化；典藏舰会多撒一圈猎犬
        frenzyT = (shU.sumMul >= 2 ? 5 : 3) * ultDurMul;
        spawnSummon(1, -Math.PI / 2 - 0.6, 130, 9 * ultDurMul);
        spawnSummon(1, -Math.PI / 2 + 0.6, 130, 9 * ultDurMul);
        if (shU.sumMul >= 2) {
          spawnSummon(1, Math.PI * 0.5 - 0.7, 150, 9 * ultDurMul);
          spawnSummon(1, Math.PI * 0.5 + 0.7, 150, 9 * ultDurMul);
        }
        burst(player.x, player.y, 34, 1, 1.8);
        ring(player.x, player.y, 220, 1);
        ultHuntNet((8 + prog() * 1.6) * ultDmgMul);
        popText(player.x, player.y - 150, '猎食编队', 1, 44);
      } else if (ultType === 2) {
        // 灯笼鱼群：三只鱼环绕输出，等于多三个自动炮台
        lureT = 16 * ultDurMul;
        lureHitT = [0, 0, 0];
        burst(player.x, player.y, 20, 2, 1.4);
        ring(player.x, player.y, 160, 2);
        ultSonarPulse((7 + prog() * 1.4) * ultDmgMul);
        popText(player.x, player.y - 150, '灯笼鱼群', 1, 44);
      } else if (ultType === 3) {
        // 吞噬风暴：一架巨颚压在正上方 10 秒，吸怪 + 吞小的 + 吐重弹
        spawnSummon(3, 0, 150, 10 * ultDurMul);
        for (var ri3 = 0; ri3 < 3; ri3++) ring(player.x, player.y - 150, 200 + ri3 * 120, 2);
        burst(player.x, player.y - 150, 30, 2, 1.6);
        ultMawOrb((10 + prog() * 2.0) * ultDmgMul);
        popText(player.x, player.y - 185, '吞噬风暴', 1, 44);
      } else if (ultType === 5) {
        // 星陨天幕（星穹）：12 颗陨星按敌群落点砸下，中心再补一颗巨型星核
        ultStarfall((11 + prog() * 2.4) * ultDmgMul);
        popText(player.x, player.y - 150, '星陨天幕', 1, 44);
      } else if (ultType === 6) {
        // 永潮淹没（永潮）：三道潮墙从下往上推，推过的地方整片清掉
        ultTideWall((16 + prog() * 3.2) * ultDmgMul);
        popText(player.x, player.y - 150, '永潮淹没', 1, 44);
      } else if (ultType === 7) {
        // 虚空坍缩（深渊意志）：黑洞吸满屏，2 秒后坍缩引爆，再反吐一圈碎星
        ultVoidCollapse((9 + prog() * 1.9) * ultDmgMul);
        popText(player.x, player.y - 185, '虚空坍缩', 1, 44);
      } else {
        // 深渊裂空：四架菱形残影绕圈 12 秒，斜向交叉扫射；超典藏再多两架
        var ghostN = shU.sumMul >= 3 ? 6 : 4;
        for (var si4 = 0; si4 < ghostN; si4++) spawnSummon(4, si4 * TAU / ghostN + 0.4, 150, 12 * ultDurMul);
        burst(player.x, player.y, 26, 1, 1.4);
        ring(player.x, player.y, 240, 1);
        /* 裂空横斩：四影正交的同一瞬间，一道横刃贴着舰体往上扫，
           把上半屏的怪一起切开——这才对得上「横扫上半屏」的文案。
           超典藏（sumMul ≥ 3）接着再补两刀，三连斩。 */
        ultRiftSlash();
        if (shU.sumMul >= 3) {
          ultSlashLeft = 3;
          ultSlashT = 0.10;
        }
        popText(player.x, player.y - 150, '深渊裂空', 1, 44);
      }
      // 深渊裂空专属：四影交叉成一束深渊光柱，竖向贯穿上半屏（只有深渊舰用激光）
      if (ultType === 4) {
        ultBeamT = 1.15 * ultDurMul;
        ultBeamTick = 0;
        ultBeamPow = (6 + prog() * 1.4) * ultDmgMul;
        ultBeamX = player.x;
      }
      // 元素附着：霜＝寒冰锥，火＝炮弹，雷＝持续电弧
      ultElemVolley();
      // 典藏舰专属：开大当下再补一发全屏爆。特效之外，伤害必须能看见
      if (shU.novaMul) {
        shipNova((18 + prog() * 5) * shU.novaMul * ultDmgMul, 'ult');
      }
      // 雷引 5 件：这一发大招期间，每 1.2 秒往场上甩一道电弧；6 件再缩到 0.7 秒、链 5 个
      if (setFx.thunder >= 5) {
        setUltT = 9 * ultDurMul;
        setArcT = 0.4;
        ring(player.x, player.y, 160, 2);
      }
    }

    /* ---------------- 终极技召唤僚机 ----------------
     * 「开大 = 身边多出几个炮口」，这是用户要的组装感。
     * 四种形态：潮汐卫（三卫环绕）/ 猎犬（双侧追射）/ 巨颚（悬顶吸吞）/ 菱形残影（交叉扫射）
     * ---------------------------------------------------------- */
    function spawnSummon(kind, ang, dist, ttl) {
      var s = summons.acquire();
      s.kind = kind;
      s.ang = ang;
      s.dist = dist;
      s.ttl = ttl;
      s.t = 0;
      s.fireT = 0.10 + Math.random() * 0.18;
      s.pullT = 0;
      s.seed = Math.random() * 6.283;
      s.x = player.x + Math.cos(ang) * dist;
      s.y = player.y + Math.sin(ang) * dist;
      ring(s.x, s.y, 44, kind === 4 ? 1 : 0);
      burst(s.x, s.y, 7, kind === 4 ? 1 : 0, 0.5);
      return s;
    }

    function summonFire(s) {
      var tgt = nearestEnemy();
      var ba = tgt ? Math.atan2(tgt.y - s.y, tgt.x - s.x) : -Math.PI / 2;
      var cnt = s.kind === 3 ? 1 : (s.kind === 4 ? 2 : 3);
      var fan = cnt > 1 ? 0.18 : 0;
      var dm = (2.4 + prog() * 0.5) * ultDmgMul * (shipNow().sumMul || 1);
      var rad = s.kind === 3 ? 26 : (s.kind === 4 ? 10 : 9);
      for (var i = 0; i < cnt; i++) {
        var b = bullets.acquire();
        var aa = ba + (i - (cnt - 1) / 2) * fan;
        b.x = s.x + Math.cos(aa) * 14;
        b.y = s.y + Math.sin(aa) * 14;
        b.vx = Math.cos(aa) * CFG.bulletSpeed * 0.92;
        b.vy = Math.sin(aa) * CFG.bulletSpeed * 0.92;
        b.r = rad;
        b.dmg = dm;
        b.ov = false;
        b.frz = false;
        b.homing = s.kind === 1 ? 2.0 : 0;
        b.focus = null;
        b.gun = s.kind === 3 ? 'sumMaw' : (s.kind === 4 ? 'sumRift' : (s.kind === 1 ? 'sumHound' : 'sumTide'));
        b.big = s.kind === 3;
        b.pierceLeft = s.kind === 3 ? 4 : 1;
        b.elem = mainElem();
        b.sum = s.kind;
        b.t = 0;
      }
      sfx('fire', 0.45);
    }

    function updateSummons(dt) {
      var a = summons.active;
      for (var i = a.length - 1; i >= 0; i--) {
        var s = a[i];
        s.t += dt;
        if (s.t >= s.ttl) {
          ring(s.x, s.y, 72, s.kind === 4 ? 1 : 0);
          burst(s.x, s.y, 11, s.kind === 4 ? 1 : 0, 0.9);
          summons.release(s);
          continue;
        }
        // 位置：巨颚钉在正上方，其余绕玩家转
        if (s.kind === 3) {
          s.x += (player.x - s.x) * Math.min(1, dt * 6);
          s.y += ((player.y - 168) - s.y) * Math.min(1, dt * 6);
        } else {
          var sp = s.kind === 4 ? 1.15 : (s.kind === 1 ? 0.55 : 0.95);
          s.ang += dt * sp;
          var tx = player.x + Math.cos(s.ang) * s.dist;
          var ty = player.y + Math.sin(s.ang) * s.dist * 0.82;
          s.x += (tx - s.x) * Math.min(1, dt * 7);
          s.y += (ty - s.y) * Math.min(1, dt * 7);
        }
        // 巨颚的吸力：把近处小怪往嘴里拽，顺带吞掉
        if (s.kind === 3) {
          s.pullT -= dt;
          var pull = s.pullT <= 0;
          var pa = enemies.active;
          for (var j = 0; j < pa.length; j++) {
            var pe = pa[j];
            if (!pe._active) continue;
            var dx = s.x - pe.x, dy = s.y - pe.y;
            var dd = Math.sqrt(dx * dx + dy * dy);
            if (dd > 230 || dd < 2) continue;
            pe.x += (dx / dd) * dt * 95;
            pe.y += (dy / dd) * dt * 95;
            if (pull && !pe.isBoss && pe.hp < 45 * (1 + stage * 0.3)) {
              damageEnemy(pe, pe.hp + 1, s.x, s.y, true);
            }
          }
          if (pull) s.pullT = 0.55;
        }
        // 开火
        s.fireT -= dt;
        if (s.fireT <= 0) {
          s.fireT = s.kind === 3 ? 0.85 : (s.kind === 4 ? 0.26 : 0.30);
          summonFire(s);
        }
      }
    }

    function renderSummons() {
      var a = summons.active;
      for (var i = 0; i < a.length; i++) {
        var s = a[i];
        var fade = s.t < 0.45 ? 0.75 + s.t * 0.4 : ((s.ttl - s.t) < 0.55 ? (s.ttl - s.t) / 0.55 : 1);
        ctx.save();
        ctx.globalAlpha = clamp(fade, 0, 1);
        ctx.translate(s.x, s.y);
        // 召唤物是「额外的炮口」，画大一点才看得见
        ctx.scale(1.7, 1.7);
        if (s.kind === 0) drawTideWing();
        else if (s.kind === 1) drawHoundWing();
        else if (s.kind === 3) drawMawWing();
        else drawRiftWing();
        ctx.restore();
      }
    }

    function drawTideWing() {
      var pw = 1 + Math.sin(time * 8) * 0.05;
      ctx.fillStyle = 'rgba(8,40,52,0.92)';
      ctx.beginPath();
      ctx.moveTo(0, -22 * pw);
      ctx.lineTo(17, 4);
      ctx.lineTo(9, 15);
      ctx.lineTo(0, 9);
      ctx.lineTo(-9, 15);
      ctx.lineTo(-17, 4);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(110,240,235,0.85)';
      ctx.lineWidth = 2;
      ctx.stroke();
      drawGlow(glowCyan, 0, 0, 26, 0.55);
      ctx.fillStyle = 'rgba(140,250,250,' + (0.35 + Math.random() * 0.3).toFixed(2) + ')';
      ctx.beginPath();
      ctx.moveTo(-4, 10); ctx.lineTo(0, 24 + Math.random() * 11); ctx.lineTo(4, 10);
      ctx.closePath(); ctx.fill();
    }

    function drawHoundWing() {
      ctx.fillStyle = 'rgba(48,16,26,0.92)';
      ctx.beginPath();
      ctx.moveTo(0, -24);
      ctx.lineTo(11, 0);
      ctx.lineTo(14, 13);
      ctx.lineTo(0, 6);
      ctx.lineTo(-14, 13);
      ctx.lineTo(-11, 0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,150,110,0.85)';
      ctx.lineWidth = 2;
      ctx.stroke();
      drawGlow(glowOrange, 0, -2, 24, 0.5);
      ctx.strokeStyle = 'rgba(255,210,180,0.7)';
      ctx.lineWidth = 2;
      for (var i = -1; i <= 1; i++) {
        ctx.beginPath();
        ctx.moveTo(i * 6 - 3, -10);
        ctx.lineTo(i * 6 + 3, 4);
        ctx.stroke();
      }
    }

    function drawMawWing() {
      ctx.fillStyle = 'rgba(30,8,30,0.95)';
      ctx.beginPath();
      ctx.ellipse(0, 0, 44, 34, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(220,120,255,0.8)';
      ctx.lineWidth = 3;
      ctx.stroke();
      var g = ctx.createRadialGradient(0, 0, 4, 0, 0, 30);
      g.addColorStop(0, 'rgba(255,90,120,0.95)');
      g.addColorStop(1, 'rgba(40,0,20,0.9)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(0, 4, 24, 18, 0, 0, TAU);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,235,220,0.95)';
      for (var i = 0; i < 9; i++) {
        var a2 = Math.PI + i * Math.PI / 8;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a2) * 24, 4 + Math.sin(a2) * 18);
        ctx.lineTo(Math.cos(a2) * 15, 4 + Math.sin(a2) * 12);
        ctx.lineTo(Math.cos(a2 + 0.16) * 24, 4 + Math.sin(a2 + 0.16) * 18);
        ctx.closePath();
        ctx.fill();
      }
      drawGlow(glowPurple, 0, 0, 62, 0.4);
    }

    function drawRiftWing() {
      ctx.fillStyle = 'rgba(30,10,50,0.9)';
      ctx.beginPath();
      ctx.moveTo(0, -20); ctx.lineTo(13, 0); ctx.lineTo(0, 20); ctx.lineTo(-13, 0);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(200,150,255,0.9)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-2, -14); ctx.lineTo(3, -3); ctx.lineTo(-3, 6); ctx.lineTo(2, 15);
      ctx.stroke();
      drawGlow(glowPurple, 0, 0, 30, 0.55);
    }

    /* ------------------------------------------------------------------ *
     * 更新
     * ------------------------------------------------------------------ */
    function update(dt) {
      time += dt;
      updateSea(dt);
      if (shake > 0) shake = Math.max(0, shake - dt * 26);
      if (zoomPunch > 0) zoomPunch = Math.max(0, zoomPunch - dt * 5.2);
      if (slowT > 0) slowT = Math.max(0, slowT - dt);
      if (redFlash > 0) redFlash = Math.max(0, redFlash - dt * 2);

      // 背景浮游生物（两个状态都动，回来时界面不死板）
      for (var i = 0; i < floaters.length; i++) {
        var f = floaters[i];
        f.y -= f.sp * dt;
        f.tw += f.tws * dt;
        if (f.y < -10) { f.y = H + 10; f.x = rand(0, W); }
      }

      // 升级弹卡的防误触计时 + 入场动画计时（此时世界已暂停，仍在跑）
      if (cardLock > 0) cardLock -= dt;
      if (state === 'levelup') {
        levelupT += dt;
        if (pickFx) pickFx.t += dt;
        // 自动战斗：等入场动画放完，自己点推荐那张（和界面上★推荐是同一套打分）
        if (autoBattle && cardLock <= 0 && cardExit <= 0 && !pickFx && cards.length) {
          autoPickT += dt;
          if (autoPickT >= 0.45) {
            var apk = bestCardIndex(cards);
            if (apk.idx >= 0) chooseCard(cards[apk.idx], apk.idx, true);
            autoPickT = 0;
          }
        }
        if (cardExit > 0) {
          cardExit -= dt;
          if (cardExit <= 0) finishPick();
        }
      }

      // 装备页长按：按住 0.5 秒弹出这件装备的详情，松手不触发点击
      if (eqHold && pointer.active) {
        eqHold.t += dt;
        if (!eqHold.done && eqHold.t >= 0.5) {
          eqHold.done = true;
          eqTip = { kind: eqHold.kind, i: eqHold.i, t: 1.6 };
          sfx('hit', 0.6);
        }
      }
      if (eqTip && eqTip.t > 0 && !pointer.active) eqTip.t -= dt;
      if (eqTip && eqTip.t <= 0) eqTip = null;

      if (state !== 'playing') return;
      /* 横屏战斗视野：整段局内逻辑临时切到「放大 1/BZ 的战斗世界坐标」，
       * 配合 render() 里的 BZ 缩放投影，实体尺寸不变但屏幕上整体缩小、视野拉开。
       * 大地图下 W/H = 相机视野尺寸，WW/WH = 整张地图尺寸，两者差 MAPK 倍。
       * try/finally 保证任何 return 都能把 W/H 还原成屏幕设计坐标。 */
      var _uw = W, _uh = H;
      W = _uw / BZ; H = _uh / BZ;
      var WW = W * MAPK, WH = H * MAPK;   // 地图尺寸（世界单位）
      try {
      if (hintT > 0) hintT -= dt;

      // 命中顿帧：极短的冻结，打击感的来源
      if (hitStop > 0) { hitStop -= dt; if (hitStop > 0) return; }
      // 子弹时间：大招落地/满级选卡那一下，世界变慢但 time 仍按真实时间走（UI/音效不拖）
      if (slowT > 0) dt *= slowAmt;

      // 有积压的选卡就弹（开局那一张、以及上一波结算的都在这里落地）
      if (pendingCards > 0) { openLevelUp(); return; }

      /* --- 自动战斗：交给它接管走位 --- */
      if (autoBattle) autoDrive(dt);
      else if (pointer.auto) { pointer.auto = false; pointer.active = false; }

      /* --- 玩家移动 --- */
      if (pointer.active) {
        player.tx = pointer.x;
        player.ty = pointer.y - CFG.playerOffsetY;
      }
      var lerp = clamp(dt * CFG.playerSpeedLerp, 0, 1);
      var mvx = (player.tx - player.x) * lerp;
      var mvy = (player.ty - player.y) * lerp;
      // 航速上限：手指拖得再远，船也只能以 playerMaxSpd 巡航
      var mvLen = Math.sqrt(mvx * mvx + mvy * mvy);
      var mvCap = CFG.playerMaxSpd * dt;
      if (mvLen > mvCap && mvLen > 0.0001) {
        mvx = mvx / mvLen * mvCap;
        mvy = mvy / mvLen * mvCap;
      }
      player.x += mvx;
      player.y += mvy;
      // 地图边界：机体走到边就顶住，边界外不存在（渲染时会画出边墙）
      player.x = clamp(player.x, 46, WW - 46);
      player.y = clamp(player.y, 70, WH - 46);

      /* --- 舰体转向：船头对准「实际位移方向」，慢速时对准最近目标 --- */
      {
        var mvSpd = Math.sqrt(mvx * mvx + mvy * mvy) / Math.max(dt, 1e-5);
        var fAim = null;
        if (mvSpd > 90) {
          fAim = Math.atan2(mvy, mvx);            // 在动：船头顺着走
        } else {
          var fT = nearestEnemy();                 // 停住：船头缓缓偏向最近的目标
          if (fT) fAim = Math.atan2(fT.y - player.y, fT.x - player.x);
        }
        if (fAim !== null) {
          var fd = fAim - player.faceA;
          while (fd > Math.PI) fd -= TAU;
          while (fd < -Math.PI) fd += TAU;
          var fMax = CFG.playerTurnRate * dt;
          var fStep = clamp(fd, -fMax, fMax);
          player.faceA += fStep;
          player.turnV = dt > 0 ? fStep / dt : 0;   // 转向角速度 → 侧倾
        } else {
          player.turnV *= 0.9;
        }
        // 侧倾（banking）：转得越快压得越多，转弯有「甩尾」的重量感
        var bankWant = clamp(-player.turnV * 0.055, -0.34, 0.34);
        player.bank += (bankWant - player.bank) * clamp(dt * 8, 0, 1);
      }

      /* --- 相机：以主角为中心，夹在地图边界内（平滑跟随，转身时有轻微滞后感） --- */
      {
        var tcx = clamp(player.x - W / 2, 0, Math.max(0, WW - W));
        var tcy = clamp(player.y - H / 2, 0, Math.max(0, WH - H));
        var camK = clamp(dt * 14, 0, 1);
        camX += (tcx - camX) * camK;
        camY += (tcy - camY) * camK;
      }

      /* --- 枪口朝向：平滑转向最近的敌人（每秒约 190°），所有舰种共用 --- */
      {
        var atg2 = nearestEnemy();
        var wantA = atg2 ? Math.atan2(atg2.y - player.y, atg2.x - player.x) : -Math.PI / 2;
        var da = wantA - aimA;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        var maxTurn = 6.5 * dt;   // 约 370°/s：基本跟着目标走，只是不逐帧抖动
        aimA += Math.max(-maxTurn, Math.min(maxTurn, da));
      }

      /* --- 合成激光：跟着舰体走，每 0.1 秒烧一次站在光柱里的敌人 --- */
      if (ultBeamT > 0) {
        ultBeamT -= dt;
        ultBeamX = player.x;
        ultBeamTick -= dt;
        if (ultBeamTick <= 0) {
          ultBeamTick = 0.1;
          var bea = enemies.active;
          for (var bi2 = 0; bi2 < bea.length; bi2++) {
            var be = bea[bi2];
            if (!be._active) continue;
            if (be.y >= player.y) continue;
            if (Math.abs(be.x - ultBeamX) < 58 + be.r) {
              damageEnemy(be, ultBeamPow, ultBeamX, player.y - 100, true);
            }
          }
        }
      }

      /* --- 过载计时 --- */
      if (player.overloadT > 0) {
        player.overloadT -= dt;
        if (player.overloadT <= 0) { player.overloadT = 0; }
      }

      /* --- 裂空横斩的刃线往上扫（伤害在开大瞬间已经结算） --- */
      if (ultSweepT > 0) {
        ultSweepT -= dt;
        ultSweepY -= dt * 1500;
      }
      /* --- 超典藏的三连斩：后面几刀按 0.1 秒一刀补上，连下半屏一起切 --- */
      if (ultSlashLeft > 0) {
        ultSlashT -= dt;
        if (ultSlashT <= 0) {
          ultSlashLeft--;
          ultSlashT = 0.10;
          ultRiftSlash(ultSlashLeft >= 0);
        }
      }

      /* --- 终极技能计时 --- */
      updateUltMeteors(dt);
      updateUltWaves(dt);
      updateUltVoid(dt);
      if (ultFx > 0) ultFx = Math.max(0, ultFx - dt * 2.2);
      if (frenzyT > 0) frenzyT = Math.max(0, frenzyT - dt);
      if (lureT > 0) {
        lureT -= dt;
        if (lureT < 0) lureT = 0;
      }
      // 三只诱饵鱼绕机转，每 0.45 秒咬最近的敌人一口
      if (lureT > 0) {
        for (var li = 0; li < 3; li++) {
          lureHitT[li] -= dt;
          var la = time * 2.4 + li * TAU / 3;
          var lx = player.x + Math.cos(la) * 118;
          var ly = player.y + Math.sin(la) * 118;
          if (lureHitT[li] <= 0) {
            var lt = null, ld = 210 * 210;
            var lea = enemies.active;
            for (var lei = 0; lei < lea.length; lei++) {
              var cand = lea[lei];
              if (!cand._active || cand.y < 0) continue;
              var d2 = dist2(lx, ly, cand.x, cand.y);
              if (d2 < ld) { ld = d2; lt = cand; }
            }
            if (lt) {
              damageEnemy(lt, (4 + prog() * 0.5) * ultDmgMul, lx, ly);
              lureHitT[li] = 0.45;
              burst(lx, ly, 5, 2, 0.6);
              ring(lx, ly, 40, 2);
            }
          }
        }
      }

      /* --- 套装机制计时：疾风态、雷链 --- */
      if (setFx.wind >= 5) {
        if (setWindT > 0) {
          setWindT = Math.max(0, setWindT - dt);
        } else {
          setWindCd -= dt;
          if (setWindCd <= 0) {
            setWindT = 2;
            setWindCd = 9;
            ring(player.x, player.y, 150, 2);
            skillSpark(player.x, player.y, 8, 'rgba(140,255,190,', 280, 4.6, 0.42, 0);
            popText(player.x, player.y - 120, '疾风态', 1, 28);
            sfx('fireCharged', 0.8);
          }
        }
      }
      if (setUltT > 0) {
        setUltT -= dt;
        if (setFx.thunder >= 5) {
          setArcT -= dt;
          if (setArcT <= 0) {
            setArcT = setFx.thunder >= 6 ? 0.7 : 1.2;
            var atg = nearestEnemy();
            if (atg) {
              var aj = setFx.thunder >= 6 ? 5 : 3;
              var amul = setFx.thunder >= 6 ? 1.6 : 1;
              addBolt(player.x, player.y - 40, atg.x, atg.y, 'rgba(190,160,255,', 5, 0);
              damageEnemy(atg, (2.2 + prog() * 0.6) * gDmg * amul, atg.x, atg.y, true, 'arc');
              thunderJump(atg, aj, (1.8 + prog() * 0.5) * gDmg * amul);
              ring(atg.x, atg.y, 60, 2);
              shake = Math.max(shake, 3);
            }
          }
        }
      }

      /* --- 自动开火：玩家只管走位和选卡，不靠手速 --- */
      player.fireT -= dt;
      if (player.fireT <= 0) {
        fireVolley();
        var ov = player.overloadT > 0;
        player.fireT = CFG.fireInterval * gFire
          * (ov ? CFG.overloadFireMul : 1)
          * (frenzyT > 0 ? 0.2 : 1)
          * (setWindT > 0 ? 0.55 : 1)
          * (lv.shard >= 3 ? 0.9 : 1);
      }

      if (player.invuln > 0) player.invuln -= dt;
      // 典藏舰：吸星力场 / 潮涌 / 虚空统御
      if (shipFxT > 0) {
        shipFxT -= dt;
        if (shipFxT <= 0) {
          shipFxT = shipCdOf();
          if (shipTrait === 't_star' || shipTrait === 't_void') starAbsorb();
          if (shipTrait === 't_wave' || shipTrait === 't_void') tideRing();
        }
      }
      if (player.hurtFlash > 0) player.hurtFlash -= dt * 3;

      /* --- 僚机炮台：贴着机身飞，只打辅助弹，不打主火力 --- */
      for (var wk = 0; wk < 3; wk++) {
        if (!wingLv[wk]) continue;
        var wtype = WING_TYPES[wk];
        var wlv = wingLv[wk];
        var woff = WING_OFF[wk];
        var wtx = player.x + woff.x, wty = player.y + woff.y;
        if (!wingInit[wk]) { wingPos[wk].x = wtx; wingPos[wk].y = wty; wingInit[wk] = true; }
        var wkk = 1 - Math.exp(-10 * dt);
        wingPos[wk].x += (wtx - wingPos[wk].x) * wkk;
        wingPos[wk].y += (wty - wingPos[wk].y) * wkk;
        wingFireT[wk] -= dt;
        if (wingFireT[wk] <= 0) {
          wingFireT[wk] = wtype.rate * (1 - 0.10 * (wlv - 1)) * (player.overloadT > 0 ? 0.72 : 1);
          var wtg = nearestEnemy();
          var wa = wtg ? Math.atan2(wtg.y - wingPos[wk].y, wtg.x - wingPos[wk].x) : -Math.PI / 2;
          var wb2 = bullets.acquire();
          wb2.x = wingPos[wk].x;
          wb2.y = wingPos[wk].y;
          wb2.vx = Math.cos(wa) * wtype.spd;
          wb2.vy = Math.sin(wa) * wtype.spd;
          wb2.r = 8;
          // 每级 +55% 伤害：一台练满的僚机大约等于半条主炮线
          wb2.dmg = CFG.bulletDmg * gDmg * wtype.dmgMul * (1 + 0.55 * (wlv - 1));
          wb2.ov = false;
          wb2.frz = false;
          wb2.homing = 0.55;          // 轻微追踪：僚机打空会很出戏
          wb2.pierceLeft = 0;
          wb2.elem = wtype.elem;
          wb2.cold = wtype.cold || 0;
          wb2.burn = wtype.burn || 0;
          wb2.rend = wtype.rend || 0;
          // 3 级的终极形态随弹体带出去，命中时才生效
          wb2.frzOn = (wk === 0 && wlv >= 3) ? 1 : 0;
          wb2.fireWall = (wk === 1 && wlv >= 3) ? 1 : 0;
          wb2.rendMax = (wk === 2 && wlv >= 3) ? 1 : 0;
          wb2.wing = wk + 1;
          wb2.t = 0;
        }
      }

      /* --- 技能特效的寿命 --- */
      for (var ski = sparks.length - 1; ski >= 0; ski--) {
        var ssp = sparks[ski];
        ssp.a += dt;
        if (ssp.a >= ssp.ttl) { sparks.splice(ski, 1); continue; }
        ssp.x += ssp.vx * dt;
        ssp.y += ssp.vy * dt;
        ssp.vx *= 1 - 2.4 * dt;
        ssp.vy *= 1 - 2.4 * dt;
      }
      for (var sbi = bolts.length - 1; sbi >= 0; sbi--) {
        bolts[sbi].a += dt;
        if (bolts[sbi].a >= bolts[sbi].ttl) bolts.splice(sbi, 1);
      }

      /* --- 火墙：燃火炮台 3 级留下的地面燃烧区 --- */
      for (var fwi = fireWalls.length - 1; fwi >= 0; fwi--) {
        var fw = fireWalls[fwi];
        fw.t += dt;
        if (fw.t >= 3.0) { fireWalls.splice(fwi, 1); continue; }
        fw.tick -= dt;
        if (fw.tick <= 0) {
          fw.tick = 0.45;
          var fwa = enemies.active.slice();
          for (var fwj = 0; fwj < fwa.length; fwj++) {
            var fwe = fwa[fwj];
            if (!fwe._active) continue;
            if (dist2(fw.x, fw.y, fwe.x, fwe.y) <= fw.r * fw.r) {
              damageEnemy(fwe, 1.5, fw.x, fw.y, true, 'flame');
            }
          }
          if (enemies.active.length) skillSpark(fw.x, fw.y, 3, 'rgba(255,160,80,', 90, 3.6, 0.5, -80);
        }
      }

      /* --- 流派氛围：机体周围常驻的、属于「我这条流派」的小颗粒。
       光靠打出去的弹幕分不清流派，环绕机体的火星/细雪/电弧/紫尘才是
       「这艘船现在带电/带火/带冰」的持续证据 --- */
      if (state === 'playing') ambientSkillFx(dt);

      /* --- 陨火：定时往视野里砸火球（流派「陨火」的签名动作） --- */
      if (lv.flame > 0 && state === 'playing') {
        meteorT -= dt;
        if (meteorT <= 0) {
          meteorT = lv.flame >= 5 ? 0.85 : (lv.flame >= 4 ? 1.05 : (lv.flame >= 3 ? 1.35 : (lv.flame >= 2 ? 1.7 : 2.4)));
          var mn2 = lv.flame >= 4 ? 2 : 1;
          for (var mi2 = 0; mi2 < mn2; mi2++) {
            // 优先砸敌人：视野内随机挑一只，没敌人就砸机体前方，别砸空地
            var mtx = camX + rand(90, viewW() - 90), mty = camY + rand(90, viewH() * 0.9);
            var cand = null, candN = 0;
            for (var mei = 0; mei < enemies.active.length; mei++) {
              var me = enemies.active[mei];
              if (!me._active || me.isBoss) continue;
              if (me.x < camX || me.x > camX + viewW() || me.y < camY || me.y > camY + viewH()) continue;
              candN++;
              if (Math.random() < 1 / candN) cand = me;
            }
            if (cand) { mtx = cand.x; mty = cand.y; }
            var mrad = lv.flame >= 5 ? 150 : (lv.flame >= 4 ? 128 : (lv.flame >= 3 ? 108 : 92));
            spawnMeteor(mtx, mty, (2.2 + lv.flame * 1.5) * fuseMul, mrad);
          }
        }
      }
      for (var mj = meteors.length - 1; mj >= 0; mj--) {
        var mt = meteors[mj];
        mt.t += dt;
        if (mt.t < mt.dur) continue;
        // 落地：AoE 伤害 + 火墙 + 冲击
        meteors.splice(mj, 1);
        var mma = enemies.active.slice();
        for (var mk2 = 0; mk2 < mma.length; mk2++) {
          var men = mma[mk2];
          if (!men._active) continue;
          var mdx = men.x - mt.x, mdy = men.y - mt.y;
          if (mdx * mdx + mdy * mdy <= mt.r * mt.r) damageEnemy(men, mt.dmg, mt.x, mt.y, true, 'flame');
        }
        ring(mt.x, mt.y, mt.r * 1.9, 1);
        burst(mt.x, mt.y, 14, 1, 1.5);
        skillSpark(mt.x, mt.y, 20, 'rgba(255,150,70,', 420, 8, 0.6, -90);
        fireWalls.push({ x: mt.x, y: mt.y, r: mt.r * 0.72, t: 0, tick: 0 });
        shake = Math.max(shake, 4);
        sfx('hit', 0.35);
      }

      /* --- 玩家子弹 --- */
      var ba = bullets.active;
      for (var bi = ba.length - 1; bi >= 0; bi--) {
        var bb = ba[bi];
        bb.t += dt;
        if (bb.seekAt && bb.t >= bb.seekAt && bb.homing <= 0) bb.homing = 1.0;

        // 追踪流派：每帧朝最近的敌人偏转，转向强度随等级提升
        if (bb.homing > 0) {
          var near = null, nd = 1e9;
          // 追踪 3 级·集火：整轮子弹咬住同一个目标；目标死了才回到「最近敌人」
          if (bb.focus && bb.focus._active) near = bb.focus;
          if (!near) {
            for (var hi = 0; hi < enemies.active.length; hi++) {
              var he2 = enemies.active[hi];
              if (!he2._active) continue;
              // 4 级起：还没进画面（y<0）的目标也能先期锁定；1~3 级只锁屏幕内的
              if (he2.y < (lv.seek >= 4 ? -80 : 10)) continue;
              var ddx = he2.x - bb.x, ddy = he2.y - bb.y;
              var dd = ddx * ddx + ddy * ddy;
              if (dd < nd) { nd = dd; near = he2; }
            }
          }
          if (near) {
            var spd = Math.sqrt(bb.vx * bb.vx + bb.vy * bb.vy) || CFG.bulletSpeed;
            var want = Math.atan2(near.y - bb.y, near.x - bb.x);
            var cur = Math.atan2(bb.vy, bb.vx);
            var diff = Math.atan2(Math.sin(want - cur), Math.cos(want - cur));
            var turn = Math.min(Math.abs(diff), 6.5 * bb.homing * dt) * (diff > 0 ? 1 : -1);
            var na = cur + turn;
            bb.vx = Math.cos(na) * spd;
            bb.vy = Math.sin(na) * spd;
          }
        }

        bb.y += bb.vy * dt;
        bb.x += bb.vx * dt;
        // 回收按「当前视野」算（外扩一屏），不是按地图算，否则子弹会横穿整张地图不回收
        if (bb.y < camY - H || bb.y > camY + H * 2 || bb.x < camX - W || bb.x > camX + W * 2) { bullets.release(bb); }
      }

      /* --- 激光 / 环绕 / 引力：三条「不靠子弹」的火力线 --- */
      if (laserFx > 0) laserFx = Math.max(0, laserFx - dt * 6.5);
      if (lv.gravity > 0) {
        gravityPull = (lv.gravity >= 5 ? 560 : (lv.gravity >= 4 ? 380 : (lv.gravity >= 3 ? 320 : (lv.gravity >= 2 ? 260 : 200))) * (hasFuse('fu_gravityblade') ? 1.45 : 1));
        // 3 级起：引力中心压到临界就引爆一次；4/5 级范围更大、频率更高
        if (lv.gravity >= 3) {
          gImplT -= dt;
          if (gImplT <= 0) {
            gImplT = lv.gravity >= 5 ? 2.0 : (lv.gravity >= 4 ? 2.6 : 3.2);
            gravityImplode();
          }
        }
      }
      else { gravityPull = 0; gImplT = 0; }

      if (lv.laser > 0) {
        laserT -= dt;
        if (laserT <= 0) {
          laserT = (lv.laser >= 5 ? 0.5 : (lv.laser >= 4 ? 0.7 : (lv.laser >= 3 ? 0.9 : (lv.laser >= 2 ? 1.2 : 1.6)))) * (hasFuse('fu_beampierce') ? 0.6 : 1);
          fireLaser();
        }
      }

      // 深渊号：常驻切割光束。不靠流派给，一直在割最近的敌人，
      // 让这艘最贵的船有「不用构建也能一直有输出」的底子
      if (shipGun === 'beam') {
        shipBeamT -= dt;
        if (shipBeamT <= 0) {
          shipBeamT = 0.28;
          var bt = nearestEnemy();
          if (bt) {
            addBolt(player.x, player.y - 30, bt.x, bt.y, 'rgba(150,225,255,', 2.6, 0);
            damageEnemy(bt, 1.9, bt.x, bt.y, true, 'arc');
          }
        }
      }

      if (lv.orbit > 0) {
        var blCount = orbitBladeCount(lv.orbit);
        // 刃环尺寸：刃身和战机一个量级（满级约 107×61），轨道半径相应外推，不然大刃会压在船身上
        var blSc = 1 + (lv.orbit - 1) * 0.07;
        var blR = (hasFuse('fu_gravityblade') ? 150 : 112) + (lv.orbit - 1) * 5;
        var bcx = player.x, bcy = player.y;
        if (hasFuse('fu_gravityblade')) bcy = player.y - 300;   // 光刃环跟着引力中心走
        var spin = lv.orbit >= 2 ? 7.2 : 5.4;
        orbitA += spin * dt;
        for (var bi2 = 0; bi2 < blCount; bi2++) {
          var angO = orbitA + (TAU / blCount) * bi2;
          var bx = bcx + Math.cos(angO) * blR;
          var by = bcy + Math.sin(angO) * blR;
          var en3 = enemies.active;
          for (var oi3 = 0; oi3 < en3.length; oi3++) {
            var oe = en3[oi3];
            if (!oe._active) continue;
            var od2 = dist2(bx, by, oe.x, oe.y);
            // 刃身大了，咬合圈跟着放大：4 级起刃再加长一档
            var rr = oe.r + (lv.orbit >= 4 ? 58 : 48) * blSc;
            if (od2 < rr * rr) {
              // 光刃每片每 0.18 秒咬一口，避免同帧几十次伤害
              if ((oe._bladeHit || 0) <= time) {
                oe._bladeHit = time + 0.18;
                damageEnemy(oe, (1.4 + lv.orbit * 0.5) * (hasFuse('fu_gravityblade') ? 2.4 : 1), bx, by, true);
                burst(bx, by, 2, 0, 0.5);
              }
            }
            // 3 级·质变：光刃碰到敌弹就把它弹碎
            if (lv.orbit >= 3) {
              var ebSet = eBullets.active;
              for (var obi = ebSet.length - 1; obi >= 0; obi--) {
                var ob = ebSet[obi];
                if (!ob) continue;
                if (dist2(bx, by, ob.x, ob.y) < (46 * blSc) * (46 * blSc)) {
                  ring(ob.x, ob.y, 26, 0);
                  skillSpark(ob.x, ob.y, 3, 'rgba(220,235,255,', 120, 3.6, 0.34, 0);
                  eBullets.release(ob);
                }
              }
            }
          }
        }
        // 5 级·终极形态：护盾环，机体周围一圈持续把敌弹撞碎
        if (lv.orbit >= 5) {
          var ebRing = eBullets.active;
          for (var ori = ebRing.length - 1; ori >= 0; ori--) {
            var orb2 = ebRing[ori];
            if (!orb2) continue;
            if (dist2(player.x, player.y, orb2.x, orb2.y) < 140 * 140) {
              if (Math.random() < 0.35) {
                ring(orb2.x, orb2.y, 24, 0);
                skillSpark(orb2.x, orb2.y, 2, 'rgba(215,235,255,', 110, 3.4, 0.32, 0);
              }
              eBullets.release(orb2);
            }
          }
        }
      }

      /* --- 吞噬 / 迟滞：两个原创机制 --- */
      if (lv.devour > 0) {
        var dRange = lv.devour >= 5 ? 300 : (lv.devour >= 4 ? 230 : (lv.devour >= 3 ? 180 : (lv.devour >= 2 ? 130 : 90)));
        var dGain = lv.devour >= 5 ? 6 : (lv.devour >= 4 ? 5 : (lv.devour >= 3 ? 4 : (lv.devour >= 2 ? 3 : 2)));
        var ebd = eBullets.active;
        for (var dvi = ebd.length - 1; dvi >= 0; dvi--) {
          var db = ebd[dvi];
          var dd2 = dist2(db.x, db.y, player.x, player.y);
          if (dd2 < dRange * dRange) {
            // 吞掉一颗弹：紫环 + 往里吸的紫色火花 + 偶尔报一次 +能量
            // （每颗都报字会糊住整个屏幕，所以按 0.25 秒节流）
            ring(db.x, db.y, 26, 4);
            skillSpark(db.x, db.y, 3, 'rgba(205,155,255,', 150, 3.6, 0.42, 0);
            if (!dvPopT || time - dvPopT > 0.25) {
              dvPopT = time;
              popText(player.x + rand(-34, 34), player.y - 118, '+' + dGain + ' 能量', 0, 18);
            }
            if (lv.devour >= 3) ring(player.x, player.y, 70, 4);
            // 吞噬 5 级·终极形态：吞弹反打一圈，把吸进来的弹幕转成自己的输出
            if (lv.devour >= 5) {
              ring(db.x, db.y, 150, 1);
              skillSpark(db.x, db.y, 6, 'rgba(205,155,255,', 230, 4.6, 0.4, 0);
              var dva = enemies.active.slice();
              for (var dvj = 0; dvj < dva.length; dvj++) {
                var dve = dva[dvj];
                if (!dve._active || dve.isBoss) continue;
                if (dist2(db.x, db.y, dve.x, dve.y) <= 200 * 200) damageEnemy(dve, 2.4, db.x, db.y, true, 'arc');
              }
            }
            // 融合·熔核：吞下去的子弹当场炸成一圈火，把周围一起点着
            if (hasFuse('fu_meltcore')) {
              ring(db.x, db.y, 96, 1);
              skillSpark(db.x, db.y, 4, 'rgba(255,150,70,', 210, 4.6, 0.4, -70);
              meltBonus = Math.min(0.30, meltBonus + 0.03);   // 吞得越多，后面每一发越重
              var mca = enemies.active.slice();
              for (var mci = 0; mci < mca.length; mci++) {
                var mce = mca[mci];
                if (!mce._active) continue;
                if (dist2(db.x, db.y, mce.x, mce.y) <= 130 * 130) {
                  damageEnemy(mce, 3.0, db.x, db.y, true, 'flame');
                  mce.burnT = Math.max(mce.burnT || 0, 3);
                  mce.burnDps = Math.max(mce.burnDps || 0, 1.6);
                }
              }
            }
            score += 3;
            if (player.overloadT <= 0) {
              player.energy += dGain;
              if (player.energy >= CFG.energyMax) gainEnergy(0);
            }
            eBullets.release(db);
          }
        }
      }

      if (lv.stasis > 0) {
        var sDur = lv.stasis >= 5 ? 2.5 : (lv.stasis >= 4 ? 1.5 : (lv.stasis >= 3 ? 1.2 : (lv.stasis >= 2 ? 0.9 : 0.6)));
        var sCd = lv.stasis >= 5 ? 2.5 : (lv.stasis >= 4 ? 3.5 : (lv.stasis >= 3 ? 5 : (lv.stasis >= 2 ? 7 : 10)));
        if (stasisT > 0) {
          stasisT -= dt;
        } else {
          stasisCd -= dt;
          if (stasisCd <= 0) {
            stasisCd = sCd;
            stasisT = sDur;
            stasisFlash = 1;
            ring(player.x, player.y, 260, 3);
            ring(player.x, player.y, 180, 3);
            popText(player.x, player.y - 150, '时间迟滞', 0, 34);
            sfx('kill', 0.6);
          }
        }
        if (stasisFlash > 0) stasisFlash = Math.max(0, stasisFlash - dt * 2.6);
      }

      /* --- 敌方子弹 --- */
      var eb = eBullets.active;
      var stasisK = stasisT > 0 ? 0.28 : (lv.stasis >= 5 ? 0.55 : 1);   // 5 级：敌弹常年半慢
      for (var ei = eb.length - 1; ei >= 0; ei--) {
        var e = eb[ei];
        if (!e) continue;               // 同上的索引失效保护
        if (e.t < 0.02) e.grazed = 0;    // 池复用时重置擦弹标记
        e.t += dt;
        e.x += e.vx * stasisK * dt;
        e.y += e.vy * stasisK * dt;
        /* 巨蚌的珍珠：飞到半路会「开壳」炸成三发交叉弹。
         * 这是大地图里少有的「逼你换位」弹种——正对着它站定会被三发夹住 */
        if (e._pearl > 0) {
          e._pearl -= dt;
          if (e._pearl <= 0) {
            var aSp = Math.atan2(e.vy, e.vx);
            for (var sp3 = -1; sp3 <= 1; sp3++) {
              var eb3 = eBullets.acquire();
              if (!eb3) break;
              var a3 = aSp + sp3 * 0.46;
              eb3.x = e.x; eb3.y = e.y;
              eb3.vx = Math.cos(a3) * 320; eb3.vy = Math.sin(a3) * 320;
              eb3.r = 10; eb3.t = 0; eb3.kind = 0; eb3._pearl = 0;
            }
            ring(e.x, e.y, 46, 1);
            burst(e.x, e.y, 5, 0, 0.4);
            eBullets.release(e);
            continue;
          }
        }
        if (e.y > camY + H * 2 || e.y < camY - H || e.x < camX - W || e.x > camX + W * 2) { eBullets.release(e); }
      }

      /* --- 波次计时 --- */
      waveTimer -= dt;
      if (waveTimer <= 0) nextWave();
      // Boss 兜底：出场 40 秒还没打死就让它咬穿防线——Boss 波打不过就是这一关没守住，
      // 扣 1 条命、Boss 重新压上来，绝不能「放它走然后当作打完了」
      if (bossAlive) {
        bossWaiting += dt;
        if (bossWaiting > 40) {
          var bf = enemies.active;
          for (var bi = bf.length - 1; bi >= 0; bi--) {
            if (bf[bi].isBoss) { burst(bf[bi].x, bf[bi].y, 24, 1, 1.4); enemies.release(bf[bi]); }
          }
          bossAlive = false;
          loseLife('Boss 突破防线');
          // 重出时血量打折（每次 ×0.62）：拖得越久越容易打死，不会出现「打不动 → 一直扣命 → 死锁」。
          // 之前 Boss 满血重出，冒烟机器人第一关就被这条锁死，220 秒里 140 秒都在磨同一个 Boss
          bossRetry = (bossRetry || 1) * 0.62;
          bossWaiting = 0;
          if (player.lives > 0) spawnBoss(bossRetry);
        }
      }

      // Boss 期间照样刷小怪（只是稀一点）：不然 Boss 一个人在那磨血，
      // 玩家没压力、局还特别长——这是之前"300 秒不死"的主因
      spawnTimer -= dt;
      if (spawnTimer <= 0 && enemies.count() < CFG.enemyCap) {
        // 局内三段节奏：开场松（先尝到爽）→ 中段压 → 波末突击
        var elapsed = CFG.waveTime - waveTimer;
        var base;
        if (elapsed < 6) base = 1.0;        // 开场先给一口气适应四面来怪
        else if (elapsed < 12) base = 0.80;
        else base = 0.55;                    // 波末突击
        var hard = Math.max(0.62, 1 - (wave - 1) * 0.06);
        // 深度加速：同样的 5 波，越深的关刷得越密，让满配也有「一屏怪可以清」的爽感；
        // 浅关（1-5）不动，保证新手前期不卡。
        var dense = 1 - Math.min(0.30, (stage - 1) * 0.016);
        // Boss 期把小怪压到很稀：弹幕本身就够难了，再拿小怪围人就不是「弹幕战」
        spawnTimer = Math.max(0.22, base * hard) * dense * (bossAlive ? 3.2 : 1);

        // 动态补怪：按「屏幕里真正看得见的怪」计数，不是按总数。
        // 但每波开头那几秒必须「不补」：一开局 vis 是 0，一补就狂刷，玩家 Lv1 直接被淹没
        var vis = 0;
        var ea0 = enemies.active;
        for (var vi0 = 0; vi0 < ea0.length; vi0++) {
          var en0 = ea0[vi0];
          if (en0._active && en0.x > camX && en0.x < camX + W && en0.y > camY && en0.y < camY + H) vis++;
        }
        if (elapsed > 6) {
          // 大地图同屏能站下的怪更多：阈值和补怪间隔一起抬高，屏幕上始终有怪可砍
          if (vis < 13) spawnTimer = Math.min(spawnTimer, 0.34);
          else if (vis < 26) spawnTimer = Math.min(spawnTimer, 0.52);
        }

          // 大地图一次刷一批：前两波 4 只，第 3 波 5 只，第 4 波起 7 只——地图大了，密度也要跟上
          var batch = wave <= 1 ? 4 : (wave <= 3 ? 5 : 7);
          for (var s = 0; s < batch; s++) {
            var roll = Math.random();
            // 怪物池按波次逐层放开：开局只有水母（好认好打、不抗主炮）；
            // 第 2 波起加棘球 / 幽光鳐，第 3 波起加灯笼蟹与盲虾，
            // 第 4 波起有管虫（发弹幕）与海蛇，第 5 波起电鳗，第 6 波起巨蚌
            if (wave >= 6 && roll > 0.955) spawnClam();
            else if (wave >= 5 && roll > 0.88) spawnEel();
            else if (wave >= 4 && roll > 0.80) spawnSerpent();
            else if (wave >= 4 && elapsed > 6 && roll > 0.72) spawnTube();
            else if (wave >= 3 && roll > 0.60) spawnCrab();
            else if (wave >= 3 && roll > 0.50) spawnShrimp();
            else if (wave >= 2 && roll > 0.34) spawnUrchin();
            else if (wave >= 2 && roll > 0.18) spawnRay();
            else spawnJelly(undefined, undefined, false);   // 四边随机刷、直接朝玩家围过来
          }
          // 高波次额外成群：一窝直接围上来，才有割草的爽感
          if (wave >= 2 && Math.random() < 0.70) {
            for (var g = 0; g < 4; g++) {
              spawnJelly(undefined, undefined, false);
            }
          }
      }

      /* --- 敌人行为 --- */
      var ea2 = enemies.active;
      for (var ni = ea2.length - 1; ni >= 0; ni--) {
        // 本轮里 killEnemy 可能一次释放多个敌人（分裂、光爆连锁），数组会缩短，
        // 索引就失效了——必须每轮重新判一次，否则会读到 undefined 直接崩
        if (ni >= ea2.length) continue;
        var en = ea2[ni];
        if (!en) continue;
        en.t += dt;
        if (en.flash > 0) en.flash -= dt * 6;
        if (en.spawnProt > 0) en.spawnProt -= dt;

        // 灼烧 / 腐蚀：每秒结算，不再走 damageEnemy（否则每帧顿帧会把世界冻住）
        if (en.burnT > 0) {
          en.burnT -= dt;
          en.hp -= (en.burnDps || 0) * dt;
          if (Math.random() < 0.22) burst(en.x + rand(-en.r * 0.5, en.r * 0.5), en.y, 1, 1, 0.3);
          // 每 0.5 秒报一次烧伤：跟腐蚀同一个节奏，持续伤害必须看得见在跳
          en.burnTickT = (en.burnTickT || 0) - dt;
          if (en.burnTickT <= 0 && en.hp > 0) {
            en.burnTickT = 0.5;
            popText(en.x + rand(-12, 12), en.y - en.r - 6,
              '烧' + Math.max(1, Math.round((en.burnDps || 0) * 0.5)), 1, 18);
          }
          if (en.hp <= 0) { killEnemy(en); continue; }
        }
        if (en.poisonT > 0) {
          en.poisonT -= dt;
          var pdps = (en.poisonDps || 0) * (en.poisonStacks || 1);
          en.hp -= pdps * dt;
          if (Math.random() < 0.18) burst(en.x, en.y + rand(-en.r * 0.4, en.r * 0.4), 1, 2, 0.25);
          // 每 0.5 秒报一次毒伤：持续伤害也得有节奏感，不能闷着掉血
          en.poisonTickT = (en.poisonTickT || 0) - dt;
          if (en.poisonTickT <= 0 && en.hp > 0) {
            en.poisonTickT = 0.5;
            popText(en.x + rand(-12, 12), en.y - en.r - 6, '☣' + Math.max(1, Math.round(pdps * 0.5)), 2, 19);
          }
          if (en.hp <= 0) { killEnemy(en); continue; }
        }

        // 引力场：把敌人聚到「机体正上方」那一点，而不是往机身上拽
        // （往机身上拽等于自己把怪拉到脸上，实测机器人会被自己的引力撞死）
        if (gravityPull > 0 && !en.isBoss) {
          var gcx = player.x, gcy = player.y - 300;
          var gdx = gcx - en.x, gdy = gcy - en.y;
          var gd = Math.sqrt(gdx * gdx + gdy * gdy) || 1;
          var inField = gd < gravityPull || lv.gravity >= 5;   // 5 级·黑洞坍缩：整屏吸附
          if (inField) {
            var gRatio = 1 - Math.min(1, gd / gravityPull);
            if (lv.gravity >= 5) {
              /* 5 级·黑洞成核：吸力直接压过怪物自身的推进（620→1380 世界单位/秒），
                 所有非 Boss 单位都被硬拽到中心点；进核 120 内再叠一层收拢，直接钉在核上。
                 同时压掉 86% 的本体推进（spd 同步生效，连开火节奏一起拖慢），基本脱不了身。 */
              var bhPull = 620 + gRatio * 760;
              var bhStep = Math.min(gd, bhPull * dt);
              en.x += gdx / gd * bhStep;
              en.y += gdy / gd * bhStep;
              if (gd < 120) {
                var bhK = Math.min(1, dt * 14);
                en.x += gdx * bhK;
                en.y += gdy * bhK;
              }
              // 钉住时给一个很小的环绕偏移，十几只叠在一起也能看出是一团而不是一块
              if ((en._bhSeed || 0) === 0) en._bhSeed = 0.6 + Math.random() * 1.8;
              if (gd < 46) {
                en.x += Math.cos(time * 2.2 + en._bhSeed) * 10 * dt;
                en.y += Math.sin(time * 2.2 + en._bhSeed) * 10 * dt;
                // 钉在核上的单位持续被碾碎出紫火星，看得见「里面吞了东西」
                if (!en._bhSparkT || time - en._bhSparkT > 0.22) {
                  en._bhSparkT = time;
                  skillSpark(en.x, en.y, 1, 'rgba(200,170,255,', 160, 4.2, 0.4, 0);
                }
              }
              if (!(en.frzT > 0)) {
                en.slowT = Math.max(en.slowT || 0, 0.3);
                en.slowF = Math.max(en.slowF || 0, 0.86);
              }
              en._bhHeld = time;
            } else {
              var gf = (0.2 + gRatio * 0.8) * 190;
              en.x += gdx / gd * gf * dt;
              en.y += gdy / gd * gf * dt;
              // 2 级起：被吸住的敌人附带轻微减速
              if (lv.gravity >= 2 && !(en.frzT > 0)) {
                en.slowT = Math.max(en.slowT || 0, 0.25);
                en.slowF = Math.max(en.slowF || 0, 0.12);
              }
            }
          }
        }

        // 低温减速：移动与开火节奏一起放慢
        var spd = 1;
        if (stasisT > 0) spd *= 0.3;
        else if (lv.stasis >= 5) spd *= 0.5;   // 5 级·终极形态：常年半慢
        if (en.slowT > 0) {
          en.slowT -= dt;
          spd = Math.min(spd, 1 - en.slowF);
          // 霜粒走冷蓝（color 0 = 青白），原来用绿色看着像中毒
          if (Math.random() < 0.3) burst(en.x + rand(-en.r, en.r), en.y + rand(-en.r, en.r), 1, 0, 0.26);
        }
        // 冻结盖过一切减速：被冻住的敌人原地不动
        if (en.frzT > 0) {
          en.frzT -= dt;
          spd = 0;
        }
        if (en.rendT > 0) en.rendT -= dt;
        // 深潜套装的「撕裂」伤口：4 秒内自己慢慢止血，期间一直吃额外伤害
        if (en.ripT > 0) {
          en.ripT -= dt;
          if (Math.random() < 0.22) burst(en.x + rand(-en.r, en.r) * 0.8, en.y + rand(-en.r, en.r) * 0.8, 1, 1, 0.3);
        }

        if (en.kind === 'jelly') {
          // 割草肉鸽：水母盯人追——四面八方的怪都往玩家身上围，不再「往下掉、掉出底就扣命」
          var jdx = player.x - en.x, jdy = player.y - en.y;
          var jd = Math.sqrt(jdx * jdx + jdy * jdy) || 1;
          en.x += (jdx / jd * en.vy + Math.sin(en.t * 1.3 + en.seed) * 40) * spd * dt;
          en.y += (jdy / jd * en.vy + Math.cos(en.t * 1.1 + en.seed) * 40) * spd * dt;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);   // 追击型怪：只有真的跑到视野外一大截才回收
        } else if (en.kind === 'shrimp') {
          en.x += en.vx * spd * dt;
          en.y += en.vy * spd * dt;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'tube') {
          // 进场：从顶端缓缓下沉到射击高度，落位前不开火（不然会在画面外就开始喷弹）
          if (en.y < en.homeY) {
            en.y = Math.min(en.homeY, en.y + en.vy * spd * dt);
            en.fireT = Math.max(en.fireT, 0.5);
          }
          en.fireT -= dt * spd;
          if (en.fireT <= 0 && en.y >= en.homeY) {
            en.fireT = Math.max(0.85, 1.75 - wave * 0.11 - (stage - 1) * 0.04);
            var cnt = 5 + Math.min(5, Math.floor(wave / 2) + Math.floor((stage - 1) / 4));
            var aim = Math.atan2(player.y - en.y, player.x - en.x);
            // 主扇面：越深越宽，两侧的弹专门封走位
            for (var q = 0; q < cnt; q++) {
              var ang = aim + (q - (cnt - 1) / 2) * 0.20;
              var eb2 = eBullets.acquire();
              eb2.x = en.x; eb2.y = en.y + 24;
              eb2.vx = Math.cos(ang) * 330; eb2.vy = Math.sin(ang) * 330;
              eb2.r = 11; eb2.t = 0; eb2.kind = 1;
            }
            // 深关追加一轮「横向对穿」：两发左右斜插，逼玩家离开中线
            if (stage >= 4 || wave >= 5) {
              for (var q2 = -1; q2 <= 1; q2 += 2) {
                var a2 = Math.PI / 2 + q2 * 0.55;
                var eb3 = eBullets.acquire();
                eb3.x = en.x + q2 * 34; eb3.y = en.y + 20;
                eb3.vx = Math.cos(a2) * 300; eb3.vy = Math.sin(a2) * 300;
                eb3.r = 10; eb3.t = 0; eb3.kind = 0;
              }
            }
          }
          // 定点炮台不会自己追人：玩家跑远之后必须回收，否则会成为打不到的常驻怪
          if (en.x < camX - W * 1.6 || en.x > camX + W * 2.6 || en.y < camY - H * 1.6 || en.y > camY + H * 2.6) enemies.release(en);
        } else if (en.kind === 'ray') {
          // 幽光鳐：朝玩家俯冲，身子上下起伏（像在水里扇翅膀）
          en.x += en.vx * spd * dt;
          en.y += (en.vy + Math.sin(en.t * 2.2 + en.seed) * 30) * spd * dt;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'crab') {
          // 灯笼蟹：贴着玩家爬，走穿屏幕就回收
          en.x += en.vx * spd * dt;
          en.y += (en.vy + Math.sin(en.t * 1.7 + en.seed) * 20) * spd * dt;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'urchin') {
          // 棘球：滚向玩家，一边自转
          en.x += en.vx * spd * dt;
          en.y += en.vy * spd * dt;
          en.spin += dt * 1.1 * spd;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'eel') {
          /* 电鳗：常态朝玩家游；蓄力 0.65s（身上冒电弧、几乎停住）→ 3.4 倍速直线猛冲 0.42s → 冷却。
           * 蓄力是「看得见的预告」，玩家有时间横拉一步；不拉就被这一下撞实 */
          if (en.charge > 0) {
            en.charge -= dt;
            en.x += en.vx * 0.12 * spd * dt;
            en.y += en.vy * 0.12 * spd * dt;
            if (Math.random() < 0.45) burst(en.x + rand(-18, 18), en.y + rand(-18, 18), 1, 0, 0.22);
            if (en.charge <= 0) {
              var aEl = Math.atan2(player.y - en.y, player.x - en.x);
              var spEl = en.baseSpd * 3.4;
              en.vx = Math.cos(aEl) * spEl; en.vy = Math.sin(aEl) * spEl;
              en.dash = 0.42;
              sfx('fireCharged', 0.34);
              burst(en.x, en.y, 7, 0, 0.5);
            }
          } else if (en.dash > 0) {
            en.dash -= dt;
            en.x += en.vx * spd * dt;
            en.y += en.vy * spd * dt;
            if (Math.random() < 0.3) burst(en.x, en.y, 1, 0, 0.2);
            if (en.dash <= 0) { en.vx *= 0.10; en.vy *= 0.10; en.dashT = rand(1.5, 2.6); }
          } else {
            en.dashT -= dt;
            var aEl2 = Math.atan2(player.y - en.y, player.x - en.x);
            var kEl = clamp(dt * 3.4, 0, 1);
            en.vx += (Math.cos(aEl2) * en.baseSpd - en.vx) * kEl;
            en.vy += (Math.sin(aEl2) * en.baseSpd - en.vy) * kEl;
            en.x += en.vx * spd * dt;
            en.y += en.vy * spd * dt;
            if (en.dashT <= 0) { en.charge = 0.65; sfx('power', 0.22); }
          }
          en.dir = en.vx >= 0 ? 1 : -1;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'serpent') {
          /* 海蛇：头按「朝向 + 正弦摆」蜿蜒追人，身节用牵引法跟着走。
           * 打它要打头；绕到侧面只会打掉尾节的光，不掉本体血 */
          var aSe = Math.atan2(player.y - en.y, player.x - en.x);
          var sway = Math.sin(en.t * 3.1 + en.seed) * 0.62;
          en.vx = Math.cos(aSe + sway) * en.baseSpd;
          en.vy = Math.sin(aSe + sway) * en.baseSpd;
          en.x += en.vx * spd * dt;
          en.y += en.vy * spd * dt;
          var pvx = en.x, pvy = en.y;
          for (var sgx = 0; sgx < en.segs.length; sgx++) {
            var sgo = en.segs[sgx];
            var sdx = pvx - sgo.x, sdy = pvy - sgo.y;
            var sdd = Math.sqrt(sdx * sdx + sdy * sdy) || 1;
            if (sdd > 26) {
              var sMove = Math.min(sdd - 26, 520 * dt);
              sgo.x += sdx / sdd * sMove;
              sgo.y += sdy / sdd * sMove;
            }
            pvx = sgo.x; pvy = sgo.y;
          }
          en.dir = en.vx >= 0 ? 1 : -1;
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'clam') {
          /* 巨蚌：慢悠悠飘到离玩家 300 就驻停，然后隔一段吐一颗珍珠（飞到半路炸成三发） */
          var dxcm = player.x - en.x, dycm = player.y - en.y;
          var dcm = Math.sqrt(dxcm * dxcm + dycm * dycm) || 1;
          if (dcm > en.stopAt) {
            en.x += dxcm / dcm * 104 * spd * dt;
            en.y += dycm / dcm * 104 * spd * dt;
          } else {
            en.x += Math.sin(en.t * 0.7 + en.seed) * 26 * dt;
            en.y += Math.cos(en.t * 0.9 + en.seed) * 26 * dt;
          }
          en.open = 0.30 + 0.70 * Math.max(0, Math.sin(en.t * 1.9 + en.seed));
          en.fireT -= dt * spd;
          if (en.fireT <= 0) {
            en.fireT = Math.max(1.5, 2.9 - wave * 0.06 - (stage - 1) * 0.06);
            var acm = Math.atan2(player.y - en.y, player.x - en.x);
            var pcl = eBullets.acquire();
            if (pcl) {
              pcl.x = en.x; pcl.y = en.y + 12;
              pcl.vx = Math.cos(acm) * 290;
              pcl.vy = Math.sin(acm) * 290;
              pcl.r = 18; pcl.t = 0; pcl.kind = 0; pcl._pearl = 0.85;
            }
            sfx('fireCharged', 0.30);
            ring(en.x, en.y, 74, 1);
          }
          if (en.x < camX - W * 1.5 || en.x > camX + W * 2.5 || en.y < camY - H * 1.5 || en.y > camY + H * 2.5) enemies.release(en);
        } else if (en.kind === 'boss') {
          updateBoss(en, dt);
        }
      }

      /* --- 碰撞：玩家子弹 ↔ 敌人 --- */
      var bl = bullets.active;
      for (var ci = bl.length - 1; ci >= 0; ci--) {
        var bu = bl[ci];
        var hit = false;
        for (var kj = ea2.length - 1; kj >= 0; kj--) {
          var tgt = ea2[kj];
          if (!tgt._active) continue;
          var rr = (tgt.r + bu.r);
          if (dist2(bu.x, bu.y, tgt.x, tgt.y) <= rr * rr) {
            // 僚机弹的三种效果：减速 / 点燃 / 破甲（破甲先上，当发就吃到增伤）
            if (bu.cold > 0 && !tgt.isBoss) {
              tgt.slowT = Math.max(tgt.slowT || 0, 2.0);
              tgt.slowF = Math.max(tgt.slowF || 0, bu.cold);
              ring(bu.x, bu.y, 30, 2);
              // 减速弹 3 级：绝对零度，直接冻住
              if (bu.frzOn) {
                tgt.frzT = Math.max(tgt.frzT || 0, 1.2);
                ring(bu.x, bu.y, 52, 2);
                skillSpark(bu.x, bu.y, 6, 'rgba(200,245,255,', 130, 4.2, 0.5, 0);
              }
            }
            if (bu.burn > 0) {
              tgt.burnT = Math.max(tgt.burnT || 0, 3);
              tgt.burnDps = Math.max(tgt.burnDps || 0, 1.1);
              // 燃烧弹 3 级：火墙，落点留一片持续燃烧的地面
              if (bu.fireWall && fireWalls.length < 5) {
                fireWalls.push({ x: bu.x, y: bu.y, r: 96, t: 0, tick: 0.2 });
                ring(bu.x, bu.y, 120, 1);
              }
            }
            if (bu.rend > 0) {
              tgt.rendT = 3;
              // 3 级深层撕裂：+50%，两发能叠到 +75%
              tgt.rendF = Math.min(bu.rendMax ? 0.75 : 0.25, (tgt.rendF || 0) + (bu.rendMax ? 0.5 : 0.25));
            }
            // 融合·时间锁：追踪弹命中即定身，且定身中的敌人吃这一发要更重
            if (hasFuse('fu_timelock') && bu.homing > 0 && !tgt.isBoss) {
              tgt.frzT = Math.max(tgt.frzT || 0, 1.1);
              if (Math.random() < 0.35) skillSpark(bu.x, bu.y, 3, 'rgba(210,240,255,', 120, 3.4, 0.4, 0);
            }
            var bdmg = bu.dmg * ((tgt.rendT || 0) > 0 ? 1 + (tgt.rendF || 0) : 1);
            // 融合·时间锁：时间被锁住的敌人，这一发的伤害 ×1.7（追踪弹本来就快，等于持续处决）
            if (hasFuse('fu_timelock') && bu.homing > 0 && (tgt.frzT || 0) > 0) bdmg *= 1.7;
            damageEnemy(tgt, bdmg, bu.x, bu.y, false, bu.elem);
            // 巨口重弹：命中后原地塌陷一圈，把旁边一起带走
            if (bu.big) {
              ring(bu.x, bu.y, 100, 1);
              skillSpark(bu.x, bu.y, 6, 'rgba(255,235,190,', 200, 4.4, 0.4, -60);
              var spl = enemies.active.slice();
              for (var sp2 = 0; sp2 < spl.length; sp2++) {
                var spe = spl[sp2];
                if (spe === tgt || !spe._active) continue;
                if (dist2(bu.x, bu.y, spe.x, spe.y) <= 96 * 96) {
                  damageEnemy(spe, bdmg * 0.45, bu.x, bu.y, true, bu.elem);
                }
              }
              shake = Math.max(shake, 4);
            }
            hit = true;
            break;
          }
        }
        if (hit) {
          if (bu.ov) ring(bu.x, bu.y, 46, 0);
          // 「穿透」卡：还有穿透次数就继续飞。必须把弹体往前推一小段，
          // 否则子弹会停在怪物身上，下一帧又命中同一只，一发弹打出十几次伤害
          if (bu.pierceLeft > 0) {
            bu.pierceLeft--;
            bu.x += bu.vx * 0.03;
            bu.y += bu.vy * 0.03;
          } else bullets.release(bu);
        }
      }

      /* --- 擦弹：贴着弹幕擦过去给奖励，躲也要躲得爽 --- */
      if (player.invuln <= 0) {
        var eba = eBullets.active;
        for (var gj = 0; gj < eba.length; gj++) {
          var gb = eba[gj];
          if (gb.grazed) continue;
          var gd2 = dist2(gb.x, gb.y, player.x, player.y);
          var hitR2 = gb.r + CFG.playerR;
          var grzR2 = hitR2 + CFG.grazeR;
          if (gd2 < grzR2 * grzR2 && gd2 > hitR2 * hitR2) {
            gb.grazed = 1;
            graze++;
            grazeFlash = 1;
            score += CFG.grazeBonus;
            if (player.overloadT <= 0) {
              player.energy += 1;
              if (player.energy >= CFG.energyMax) gainEnergy(0);
            }
            burst(gb.x, gb.y, 3, 2, 0.45);
            if (graze % 5 === 0) popText(player.x, player.y - 74, '擦弹 x' + graze, 2, 26);
          }
        }
      }

      /* --- 灯鲸·诱饵光场：把敌方子弹吸到诱饵灯上换能量 --- */
      if (shipTrait === 't_lamp') {
        var lampX = player.x, lampY = player.y - 104;
        var lb = eBullets.active;
        for (var lm = lb.length - 1; lm >= 0; lm--) {
          var lbb = lb[lm];
          if (!lbb._active) continue;
          if (dist2(lbb.x, lbb.y, lampX, lampY) < 132 * 132) {
            lbb.x += (lampX - lbb.x) * 0.16;
            lbb.y += (lampY - lbb.y) * 0.16;
            if (dist2(lbb.x, lbb.y, lampX, lampY) < 30 * 30) {
              eBullets.release(lbb);
              lampAbsorb++;
              gainEnergy(4);
              ring(lampX, lampY, 44, 2);
              skillSpark(lampX, lampY, 3, 'rgba(255,225,150,', 120, 3.2, 0.36, -70);
              if (lampAbsorb % 6 === 0) popText(lampX, lampY - 34, '诱饵吸收 ×' + lampAbsorb, 3, 24);
            }
          }
        }
      }

      /* --- 碰撞：敌方子弹 / 敌人身体 ↔ 玩家 --- */
      if (player.invuln <= 0) {
        for (var pj = eBullets.active.length - 1; pj >= 0; pj--) {
          var pb = eBullets.active[pj];
          if (dist2(pb.x, pb.y, player.x, player.y) < (pb.r + CFG.playerR) * (pb.r + CFG.playerR)) {
            eBullets.release(pb);
            hurtPlayer();
            break;
          }
        }
      }
      if (player.invuln <= 0) {
        for (var hj = ea2.length - 1; hj >= 0; hj--) {
          var he = ea2[hj];
          if (!he._active) continue;
          // Boss 现在固定在上方，不做碰撞伤害：玩家自己贴上去打就该给输出空间，
          // 不能因为「想打它」反而被扣命
          if (he.isBoss) continue;
          var hr = he.r * 0.5 + CFG.playerBodyR - 4;
          if (dist2(he.x, he.y, player.x, player.y) < hr * hr) {
            // 撞开而不是硬撞：这只怪当场被撞散，避免同一只反复贴着玩家扣命
            if (!he.isBoss) { burst(he.x, he.y, 10, 1, 0.8); enemies.release(he); }
            hurtPlayer();
            break;
          }
        }
      }

      /* --- 光尘：先弹开，近了就被吸过去 --- */
      var oa = orbs.active;
      for (var oi = oa.length - 1; oi >= 0; oi--) {
        var ob = oa[oi];
        ob.t += dt;
        var odx = player.x - ob.x, ody = player.y - ob.y;
        var od = Math.sqrt(odx * odx + ody * ody) || 1;
        if (od < 320 * orbPullMul) {
          // 吸力随距离和时间变强，最后一段是「嗖」地被吸走
          ob.mag = Math.min(1, ob.mag + dt * 3.2);
          var pull = 520 + ob.mag * 1100;
          ob.vx += odx / od * pull * dt;
          ob.vy += ody / od * pull * dt;
          ob.vx *= 0.95; ob.vy *= 0.95;
        } else {
          // 吸不到的时候也慢慢往玩家那边漂，否则光尘会一路飘出屏幕、堆在上面不回来
          ob.vx += odx / od * 150 * dt;
          ob.vy += ody / od * 150 * dt;
          ob.vx *= 0.9; ob.vy *= 0.9;
        }
        ob.x += ob.vx * dt; ob.y += ob.vy * dt;
        if (od < 34) {
          // 拾取：一点点能量 + 一点分，真正的爽感是几十个一起吸过来
          score += 2;
          if (player.overloadT <= 0) {
            // 诱饵灯：每颗光尘额外 +1 能量
            player.energy += (1 * ob.val + (meta.gear === 1 ? 1 : 0)) * gEnergy;
            if (player.energy >= CFG.energyMax) gainEnergy(0);
          }
          burst(ob.x, ob.y, 2, 0, 0.35);
          orbs.release(ob);
        } else if (ob.t > ob.ttl) {
          orbs.release(ob);
        }
      }

      /* --- 伤害飘字 --- */
      var poa = pops.active;
      for (var poi = poa.length - 1; poi >= 0; poi--) {
        var pb2 = poa[poi];
        pb2.t += dt;
        pb2.y += pb2.vy * dt;
        pb2.vy *= 0.92;
        if (pb2.t >= pb2.ttl) pops.release(pb2);
      }

      /* --- 连杀 / 擦弹计时 --- */
      if (comboT > 0) { comboT -= dt; if (comboT <= 0) combo = 0; }
      if (comboPulse > 0) comboPulse = Math.max(0, comboPulse - dt * 3.5);
      if (grazeFlash > 0) grazeFlash -= dt * 2.2;
      if (skillToast && skillToast.t > 0) skillToast.t -= dt;
      if (pickFlashT > 0) pickFlashT -= dt;
      if (ultBtnFlash > 0) ultBtnFlash -= dt;

      /* --- 机体特性：持续型的放这里跑 --- */
      if (state === 'playing') {
        // 深潜者：不受伤就越来越狠（每受一次伤清零）
        if (shipTrait === 't_deep') {
          tideT += dt;
          tideMul = 1 + Math.min(0.25, tideT * 0.015);
        }
        // 深渊：定时撕裂口
        if (shipTrait === 't_abyss') {
          riftCd -= dt;
          if (riftCd <= 0) { riftCd = 10; spawnRift(); }
        }
        if (rifts.length) updateRifts(dt);
        if (summons.count()) updateSummons(dt);
      }

      /* --- 粒子 / 环 --- */
      var pa = particles.active;
      for (var pi = pa.length - 1; pi >= 0; pi--) {
        var pp = pa[pi];
        pp.life += dt;
        pp.x += pp.vx * dt;
        pp.y += pp.vy * dt;
        pp.vx *= 0.94; pp.vy *= 0.94;
        if (pp.life >= pp.ttl) particles.release(pp);
      }
      var ra = rings.active;
      for (var ri = ra.length - 1; ri >= 0; ri--) {
        var rg = ra[ri];
        rg.life += dt;
        rg.r = 12 + (rg.max - 12) * (rg.life / rg.ttl);
        if (rg.life >= rg.ttl) rings.release(rg);
      }

      /* --- 尾迹 --- */
      if (Math.random() < 0.55) trail(player.x + rand(-8, 8), player.y + 46, 0);
      } finally { W = _uw; H = _uh; }
    }

    /* ------------------------------------------------------------------ *
     * Boss 状态机：诱饵灯喷弹（无敌） → 张口冲刺（可伤） → 虚弱（双倍伤害）
     * ------------------------------------------------------------------ */
    /* ------------------------------------------------------------------ *
     * Boss：固定靶 + 弹幕
     * 不游走、不俯冲，就在上方正中停着——压力全部来自弹幕。
     * 血量越低弹幕越凶（三档），所以「打得动」本身就是推进故事的东西。
     * ------------------------------------------------------------------ */
    function bossStage(b) {
      // 第 1 关的 Boss（stage 1）只给「温和档」：那时候玩家手上才 7–12 张卡，
      // 一上来就三档全开的话，不会躲弹幕的人第一关就被打死了
      if (stage <= 1) return 0;
      var r = clamp(b.hp / b.maxHp, 0, 1);
      return r > 0.62 ? 0 : (r > 0.28 ? 1 : 2);
    }

    // 一发敌弹
    function bossBullet(bx, by, a, spd, r, kind) {
      var eb = eBullets.acquire();
      eb.x = bx; eb.y = by;
      eb.vx = Math.cos(a) * spd;
      eb.vy = Math.sin(a) * spd;
      eb.r = r || 14; eb.t = 0; eb.kind = kind || 0;
      return eb;
    }

    // 扇形扫射：两条（或三条）弹流在 Boss 下方 ±66° 的范围内来回摆。
    // 全向螺旋有一半弹是往屏幕上边飞出去的——那不是压力，是浪费。
    // 只打玩家所在的下半区，每发都是威胁，画面上才成"帘"
    function bossSpiral(b, arms) {
      for (var i = 0; i < arms; i++) {
        var a = Math.PI / 2 + Math.sin(b.spiralA + i * Math.PI) * 1.15;
        bossBullet(b.x + Math.cos(a) * 60, b.y + Math.sin(a) * 60, a, 300, 13, 0);
      }
      b.spiralA += 0.9;          // 约 7 发扫一个来回，节奏感明显
    }

    // 环形爆发：只发下半区扇形的一排（不是整圈），固定留 2 个缺口。
    // 缺口随缓慢旋转挪位置，玩家必须跑过去才躲得掉
    function bossRing(b, count, gapHalf) {
      var a0 = Math.PI * 0.10, a1 = Math.PI * 0.90;
      var span = a1 - a0;
      var ga = time * 0.55;
      for (var i = 0; i < count; i++) {
        var a = a0 + span * (i / (count - 1));
        var inGap = false;
        for (var g = 0; g < 2; g++) {
          var gcenter = a0 + span * ((((ga + g * 0.5) % 1) + 1) % 1);
          if (Math.abs(a - gcenter) < gapHalf) { inGap = true; break; }
        }
        if (inGap) continue;
        bossBullet(b.x, b.y, a, 340, 14, 0);
      }
      // 放出来的时候震一下，让玩家知道「这排要来了」
      ring(b.x, b.y, 190, 1);
      shake = Math.max(shake, 9);
      sfx('boss');
    }

    // 瞄准点射：小扇形直指玩家当前位置，速度快（预判压力），越深扇面越宽
    function bossAim(b, cnt, spread) {
      cnt = cnt || 3; spread = spread || 0.10;
      var base = Math.atan2(player.y - b.y, player.x - b.x);
      for (var i = 0; i < cnt; i++) {
        var a = base + (i - (cnt - 1) / 2) * spread;
        bossBullet(b.x, b.y + 40, a, 380, 12, 1);
      }
    }

    // 波浪帘：整排慢速下落，每发左右反相漂移，留一个随时间挪动的缺口。
    // 「看着整片压下来、但缝在动」是这版最阴的一招
    function bossCurtain(b, n, spd, gapW, phase) {
      var ph = (phase || 0);
      var gapX = 0.5 + 0.34 * Math.sin(time * 0.9 + ph);   // 缺口位置（0..1）
      for (var i = 0; i < n; i++) {
        var tx = (i + 0.5) / n;
        if (Math.abs(tx - gapX) < gapW) continue;
        var x = camX + W * 0.03 + W * 0.94 * tx + Math.sin(time * 1.5 + tx * TAU * 1.5 + ph) * 38;
        var eb = bossBullet(x, b.y + 30, Math.PI / 2, spd, 12, 0);
        eb.vx = Math.cos(time * 1.8 + tx * TAU + ph) * 70;   // 左右漂，逼玩家跟着挪
      }
      shake = Math.max(shake, 5);
    }

    // 双层对转环：内圈小弹慢、外圈大弹快，缺口反向旋转（两圈交替夹人）
    function bossTwinRing(b, n, gapHalf, spd) {
      var a0 = Math.PI * 0.08, a1 = Math.PI * 0.92, span = a1 - a0;
      var g1 = (time * 0.55) % 1, g2 = (1.0 - (time * 0.42) % 1) % 1;
      for (var i = 0; i < n; i++) {
        var a = a0 + span * (i / (n - 1));
        if (Math.abs(a - (a0 + span * g1)) < gapHalf) continue;
        if (Math.abs(a - (a0 + span * g2)) < gapHalf) continue;
        bossBullet(b.x, b.y, a, spd, 13, i % 2 ? 1 : 0);
      }
      ring(b.x, b.y, 210, 1);
      shake = Math.max(shake, 9);
      sfx('boss');
    }

    // 所有 Boss 共用：进场 → 停在固定位置（Boss 全程不动，压力全靠弹幕）
    function bossEnter(b, dt) {
      b.phaseT += dt;
      // 大地图下 Boss 的位置按「视野」算：永远停在视野上方居中，不会因为玩家跑开而跟丢
      var by = camY + (b.bossY || 336);
      if (b.y < by) {
        b.y = Math.min(by, b.y + 420 * dt);
        return false;
      }
      b.y = by;
      b.x = camX + W / 2;
      return true;
    }

    function updateBoss(b, dt) {
      if (!bossEnter(b, dt)) return;
      var bt = b.bossType || 0;
      if (bt === 1) updateBossCrab(b, dt);
      else if (bt === 2) updateBossLantern(b, dt);
      else if (bt === 3) updateBossWreck(b, dt);
      else if (bt === 4) updateBossUrchin(b, dt);
      else updateBossLeviathan(b, dt);
    }

    // 巨口：扇形帘 + 环形缺口 + 波浪帘 + 瞄准连发
    function updateBossLeviathan(b, dt) {
      var st = bossStage(b);

      // 扇形扫射：三档速度/臂数不同
      b.fireT -= dt;
      if (b.fireT <= 0) {
        b.fireT = st === 0 ? 0.34 : (st === 1 ? 0.22 : 0.15);
        bossSpiral(b, st === 0 ? 2 : (st === 1 ? 4 : 5));
      }

      // 每三轮环形里夹一轮波浪帘：节奏从「环」变「帘」，走位要一直换
      b.burstT -= dt;
      if (b.burstT <= 0) {
        if (b.chargeT <= 0) {
          b.chargeT = 0.5;                 // 进入蓄力
        }
      }
      if (b.chargeT > 0) {
        b.chargeT -= dt;
        if (b.chargeT <= 0) {
          b.chargeT = 0;
          b.burstT = st === 0 ? 2.8 : (st === 1 ? 1.9 : 1.35);
          b.burstN = (b.burstN || 0) + 1;
          if (st >= 1 && b.burstN % 3 === 0) {
            bossCurtain(b, st === 1 ? 13 : 17, 210, st === 1 ? 0.10 : 0.075, 0.6);
          } else if (st === 2) {
            bossTwinRing(b, 34, 0.17, 370);
          } else {
            bossRing(b, st === 0 ? 14 : (st === 1 ? 22 : 26), 0.26);
          }
        }
      }

      // 瞄准连发：越到后面越勤、发数越多
      b.aimT -= dt;
      if (b.aimT <= 0) {
        b.aimT = st === 0 ? 1.8 : (st === 1 ? 1.05 : 0.68);
        bossAim(b, st === 0 ? 3 : (st === 1 ? 6 : 9), 0.075);
      }
    }

    // 蟹王：两只巨钳轮流扫扇形 + 中央蓄力打一束三列光柱
    function updateBossCrab(b, dt) {
      var st = bossStage(b);
      // 钳子开合节奏（渲染用）
      b.clawPhase = (b.clawPhase || 0) + dt * 2.4;

      b.clawT -= dt;
      if (b.clawT <= 0) {
        b.clawT = st === 0 ? 0.54 : (st === 1 ? 0.33 : 0.24);
        b.side = -(b.side || 1);            // 左右交替
        var cnt = st === 0 ? 7 : (st === 1 ? 9 : 11);
        var sides = st === 0 ? [b.side] : [-1, 1];   // 深档两只钳同时夹
        for (var si = 0; si < sides.length; si++) {
          var clx = sides[si] * b.r * 1.04, cly = b.r * 0.10;
          var aim = Math.atan2(player.y - (b.y + cly), player.x - (b.x + clx));
          for (var i = 0; i < cnt; i++) {
            var a = aim + (i - (cnt - 1) / 2) * 0.115;
            bossBullet(b.x + clx, b.y + cly, a, 325, 13, 0);
          }
          ring(b.x + clx, b.y + cly, 74, 1);
        }
        sfx('boss');
      }

      // 中央光柱：蓄力 0.45 秒（钳口收拢 + 核心变亮），三/五列并排直冲玩家
      b.beamT -= dt;
      if (b.beamT <= 0 && b.chargeT <= 0) b.chargeT = 0.45;
      if (b.chargeT > 0) {
        b.chargeT -= dt;
        if (b.chargeT <= 0) {
          b.chargeT = 0;
          b.beamT = st === 0 ? 3.6 : (st === 1 ? 2.4 : 1.75);
          var aim2 = Math.atan2(player.y - b.y, player.x - b.x);
          var nx = Math.cos(aim2 + Math.PI / 2), ny = Math.sin(aim2 + Math.PI / 2);
          var cols = st === 0 ? 3 : (st === 1 ? 5 : 5);
          for (var k = 0; k < cols; k++) {
            var off = (k - (cols - 1) / 2) * 26;
            bossBullet(b.x + nx * off, b.y + ny * off + 30, aim2, 620, 16, 0);
          }
          // 深档光束后面跟一排波浪帘，光柱冲锋时还得管下半屏
          if (st === 2) bossCurtain(b, 14, 200, 0.09, 1.3);
          shake = Math.max(shake, 11);
          ring(b.x, b.y, 150, 1);
          sfx('boss');
        }
      }
    }

    // 母舰：伞盖整圈脉冲（带缓慢旋转的缝） + 第二圈错位脉冲 + 触须追踪弹
    function updateBossLantern(b, dt) {
      var st = bossStage(b);
      b.pulseT -= dt;
      if (b.pulseT <= 0) {
        b.pulseT = st === 0 ? 2.1 : (st === 1 ? 1.4 : 1.0);
        var n = st === 0 ? 20 : (st === 1 ? 28 : 34);
        var off = time * 0.42;
        for (var i = 0; i < n; i++) {
          var a = off + i * TAU / n;
          bossBullet(b.x, b.y, a, 265, 12, 0);
        }
        // 深档：第二圈小弹，相位错开 2π/3，两圈叠成「旋转的花」
        if (st >= 1) {
          var n2 = st === 1 ? 16 : 22;
          for (var j = 0; j < n2; j++) {
            var a2b = off * 1.7 + Math.PI / 3 + j * TAU / n2;
            var eb2 = bossBullet(b.x, b.y, a2b, 200, 9, 1);
            eb2.vx += Math.cos(a2b) * 20;
          }
        }
        ring(b.x, b.y, 250, 1);
        sfx('boss');
      }
      // 触须追踪弹：默认 4 发，深档 6 发并带一点横向扩散
      b.aimT -= dt;
      if (b.aimT <= 0) {
        b.aimT = st === 0 ? 1.7 : (st === 1 ? 1.15 : 0.85);
        var tn = st === 0 ? 4 : (st === 1 ? 6 : 6);
        for (var t2 = 0; t2 < tn; t2++) {
          var a3 = Math.PI / 2 + (t2 - (tn - 1) / 2) * (st === 0 ? 0.40 : 0.30);
          bossBullet(b.x + Math.cos(a3) * 78, b.y + Math.sin(a3) * 92, a3, 255, 12, 1);
        }
      }
    }

    // 要塞：左右炮塔反向扫射（斜穿弹流） + 定时一排带缺口的弹幕墙 + 深档波浪帘
    function updateBossWreck(b, dt) {
      var st = bossStage(b);
      b.turretA += dt * (st === 0 ? 1.7 : (st === 1 ? 2.6 : 3.2));
      b.fireT -= dt;
      if (b.fireT <= 0) {
        b.fireT = st === 0 ? 0.08 : (st === 1 ? 0.06 : 0.045);
        for (var s2 = -1; s2 <= 1; s2 += 2) {
          var base = Math.PI / 2 + s2 * Math.sin(b.turretA) * 1.02;
          bossBullet(b.x + s2 * b.r * 0.92, b.y + b.r * 0.14, base, 335, 12, 0);
        }
      }
      // 弹幕墙：一排慢弹，固定留一个缺口，缺口每轮换位置；深档缺口只有 1 格
      b.burstT -= dt;
      if (b.burstT <= 0) {
        b.burstT = st === 0 ? 2.7 : (st === 1 ? 1.9 : 1.45);
        var gap = 1 + Math.floor(Math.random() * 7);
        var gapW = st === 0 ? 2 : 1;
        for (var i = 0; i < 11; i++) {
          if (Math.abs(i - gap) <= gapW - 0.5) continue;
          bossBullet(b.x + (i - 5) * 56, b.y + 40, Math.PI / 2, 185, 15, 0);
        }
        // 深档再叠一层波浪帘：墙 + 帘上下夹，只能贴缝走
        if (st === 2) bossCurtain(b, 13, 195, 0.08, 2.2);
        shake = Math.max(shake, 7);
        sfx('boss');
      }
    }

    // 棘轮王：24 根刺尖同时放射 + 自转三臂螺旋
    function updateBossUrchin(b, dt) {
      var st = bossStage(b);
      b.spin += dt * 0.55;
      b.spikeT -= dt;
      if (b.spikeT <= 0) {
        b.spikeT = st === 0 ? 2.2 : (st === 1 ? 1.45 : 1.05);
        var sn = st === 0 ? 24 : (st === 1 ? 32 : 40);
        for (var i2 = 0; i2 < sn; i2++) {
          var a3 = b.spin + i2 * TAU / sn;
          // 朝上的那几根发得慢，朝下的快——威胁集中在下半屏
          var sp3 = Math.sin(a3) > 0.1 ? 320 : 200;
          bossBullet(b.x + Math.cos(a3) * b.r * 1.22, b.y + Math.sin(a3) * b.r * 1.22, a3, sp3, 11, 0);
        }
        // 深档：刺环放完紧跟一圈对转环，两波浪叠在一起
        if (st === 2) bossTwinRing(b, 26, 0.18, 300);
        ring(b.x, b.y, 230, 1);
        sfx('boss');
      }
      b.fireT -= dt;
      if (b.fireT <= 0) {
        b.fireT = st === 0 ? 0.44 : (st === 1 ? 0.28 : 0.20);
        b.spiralA += 0.62;
        var arms = st === 0 ? 3 : (st === 1 ? 5 : 6);
        for (var i3 = 0; i3 < arms; i3++) {
          var a4 = Math.PI / 2 + Math.sin(b.spiralA + i3 * TAU / arms) * 1.15;
          bossBullet(b.x, b.y, a4, 305, 12, 0);
        }
        // 深档再夹一条下垂帘，刺与帘一起压
        if (st === 2) bossCurtain(b, 9, 185, 0.08, 3.1);
      }
    }

    /* ------------------------------------------------------------------ *
     * 伤害结算
     * ------------------------------------------------------------------ */
    function damageEnemy(e, dmg, hx, hy, echo, elem) {
      if (!e._active) return;
      if (e.godBoss) return;   // 截图用：Boss 不掉血，弹幕编排才看得全
      // 刚出生 / 还没进画面的敌人不可伤：否则会被追踪弹在屏幕外打死，
      // 玩家整局只看见子弹飞出去，屏幕上是空的
      // 视野判定一律走 viewW()/viewH()：这个函数会在 update 之外被调用（玩家点大招按钮时
      // fireUlt → 各种瞬发范围伤害都走这里），那时 W/H 还是屏幕设计尺寸（1080×607），
      // 而真实视野是 2224×1250 —— 直接用 W/H 会把屏幕右半边的怪全部判成「不在画面里」打不掉
      if (e.spawnProt > 0 || e.x < camX - viewW() * 0.10 || e.x > camX + viewW() * 1.10 || e.y < camY - viewH() * 0.15 || e.y > camY + viewH() * 1.10) return;
      // 元素克制：这是「深渊」这一层的策略——同一套火力，打对元素就是明显更快。
      // 结算只在「第一层伤害」上做，链式/爆炸/灼烧的二次伤害走原始数值，避免反复乘
      if (!echo) {
        var el = elem || 'phys';
        var mul = 1;
        if (e.weak === el) mul *= 1.35;                 // 打到它的弱点
        if (e.resist === el) mul *= 0.78;               // 撞在它的抗性上
        if (stageWeak === el) mul *= 1.22;              // 这一关的弱点元素（HUD 有标）
        if (mul !== 1) dmg *= mul;
      }
      if (e.isBoss) {
        // Boss 是固定靶，全程可打：没有无敌帧，压力由弹幕来给
        // 虚弱期的双倍伤害也去掉了——它不冲刺了，就不该有「等虚弱期」这种利用点
        if (e.chargeT > 0 && Math.random() < 0.4) {
          // 蓄力时打上去有金属火花，提示「现在是最好的输出窗口」
          burst(hx, hy, 3, 1, 0.7);
        }
      }
      if (hasFuse('fu_frostburst') && (e.frzT || 0) > 0) dmg *= 1.35;    // 冻住的敌人更脆
      if (hasFuse('fu_timelock') && (e.frzT || 0) > 0) dmg *= 1.30;      // 时间锁住的敌人吃得更重
      dmg *= fuseMul;                                                       // 无限融合：每层融合/升华都让全局伤害再涨
      // 机体特性：潮汐蓄力 / 吞噬累积，只乘第一层伤害
      if (!echo) dmg *= traitDmgMul();
      // 猎食标记：连打 3 次就上标，被标记者吃 +40%
      if (shipTrait === 't_hunt' && !e.isBoss && !echo) {
        e.hitCnt = (e.hitCnt || 0) + 1;
        if (e.hitCnt >= 3 && !e.huntMark) {
          e.huntMark = 1;
          ring(e.x, e.y, e.r + 36, 1);
          skillSpark(e.x, e.y, 6, 'rgba(255,150,120,', 210, 4.2, 0.42, 0);
        }
        if (e.huntMark) dmg *= 1.40;
      }
      // 已经撕开的伤口：这段期间多挨 22%
      if (!echo && (e.ripT || 0) > 0) dmg *= 1.22;
      // 迟滞 3 级·质变：全场慢下来的这段时间，所有伤害 +50%
      if (stasisT > 0 && lv.stasis >= 3) dmg *= 1.5;
      e.hp -= dmg;
      // 深潜 5 件·撕裂：命中就有机会再撕一道新口子
      if (!echo && !e.isBoss && setFx.deep >= 5 && Math.random() < 0.25) {
        if (!(e.ripT > 0)) {
          ring(e.x, e.y, e.r + 26, 0);
          skillSpark(e.x, e.y, 4, 'rgba(255,140,90,', 190, 4.4, 0.4, 0);
        }
        e.ripT = 4;
      }
      dmgTotal += dmg;              // 调试口径：本局真实打出的伤害总量
      e.flash = 1;
      burst(hx, hy, e.isBoss ? 3 : 4, e.isBoss ? 1 : 0, 0.8);
      sfx('hit', e.isBoss ? 0.7 : 1);

      // 伤害飘字：Boss 虚弱期和过载期是金色；普通命中只要够重也转金色，
      // 让「这一下打疼了」在一屏数字里先被看见
      var crit = (e.isBoss && e.phase === 2) || player.overloadT > 0 || dmg >= 30;
      // 字号跟着伤害走：大数字要能一眼看到，打击感才够
      var dsz = crit ? 58 : 44;
      if (dmg >= 100) dsz += 14;
      else if (dmg >= 30) dsz += 8;
      else if (dmg >= 6) dsz += 4;
      popText(e.x, e.y - e.r * 0.5, fmtDmg(dmg), crit ? 1 : 0, dsz);
      // 重击给一点短促的震屏，和普通命中区分开
      if (!echo && dmg >= 30) shake = Math.max(shake, Math.min(3.6, 1.0 + dmg / 140));

      // 低温流派：命中就上减速，第三级让水母分裂失效
      if (lv.frost > 0 && !e.isBoss) {
        var frL = lv.frost;
        e.slowT = frL >= 4 ? 3.0 : (frL >= 2 ? 2.0 : 1.5);
        e.slowF = frL >= 4 ? 0.70 : (frL >= 3 ? 0.55 : (frL >= 2 ? 0.45 : 0.3));
        // 5 级·终极形态：命中即冻结 1 秒（冻结盖过减速，原地不动）
        if (frL >= 5) e.frzT = Math.max(e.frzT || 0, 1.0);
        // 冰的反馈：一圈冷蓝冰环 + 几片向上飘的冰晶，命中的那一瞬间看得出来
        if (Math.random() < 0.75) {
          ring(e.x, e.y, e.r + 34, 3);
          skillSpark(e.x, e.y, 4, 'rgba(180,240,255,', 160, 4.2, 0.46, -34);
        }
      }

      // 融合·霜爆：命中即冻，并在命中点把周围一圈一起冻住
      if (hasFuse('fu_frostburst') && !e.isBoss && !echo) {
        e.frzT = Math.max(e.frzT || 0, 0.8);
        var fsa = enemies.active.slice();
        for (var fsi = 0; fsi < fsa.length; fsi++) {
          var fse = fsa[fsi];
          if (fse === e || !fse._active || fse.isBoss) continue;
          if (dist2(e.x, e.y, fse.x, fse.y) <= 115 * 115) {
            fse.frzT = Math.max(fse.frzT || 0, 0.5);
            fse.slowT = Math.max(fse.slowT || 0, 2.0);
            fse.slowF = Math.max(fse.slowF || 0, 0.4);
            // 冰片本身也割一刀：只用控不输出，会显得「拿了融合却没变强」
            damageEnemy(fse, 1.0, e.x, e.y, true, 'frost');
          }
        }
        if (Math.random() < 0.55) {
          ring(e.x, e.y, 130, 3);
          skillSpark(e.x, e.y, 6, 'rgba(200,245,255,', 190, 4.8, 0.45, 0);
        }
      }

      // 电弧流派：命中后跳到附近的敌人，等级决定跳几次
      // echo = 这次伤害本身就是链/爆的结果，不再往外扩散（否则会递归到爆栈）
      if (lv.arc > 0 && !e.isBoss && !echo) arcChain(e, dmg);

      // 灼烧：命中点燃，2 级开始连周围一起烧
      if (lv.flame > 0 && !e.isBoss) {
        e.burnT = lv.flame >= 4 ? 5 : 3;
        e.burnDps = 1.6 * (lv.flame >= 2 ? 1.6 : 1) * (lv.flame >= 4 ? 1.3 : 1);
        if (lv.flame >= 2) fireAround(e.x, e.y, lv.flame >= 4 ? 95 : 70);
        // 火苗往上升：橙色火花带负向初速，和冰晶的「往下飘」区分开
        skillSpark(e.x, e.y, 4, 'rgba(255,150,70,', 175, 4.4, 0.5, -130);
      }
      // 腐蚀：可叠层，2 级能叠 5 层。Boss 不吃持续伤害，但命中照样要给视觉反馈
      if (lv.venom > 0 && !e.isBoss) {
        var vmax2 = lv.venom >= 4 ? 8 : (lv.venom >= 2 ? 5 : 3);
        e.poisonStacks = Math.min(vmax2, (e.poisonStacks || 0) + 1);
        e.poisonT = lv.venom >= 4 ? 8 : 6;
        e.poisonDps = 1.2 * (lv.venom >= 2 ? 1.5 : 1) * (lv.venom >= 4 ? 1.35 : 1);
        // 毒液往下滴：绿色火花带正向初速（等级越高滴得越狠）
        skillSpark(e.x, e.y, 2 + lv.venom, 'rgba(150,240,140,', 110 + lv.venom * 35, 3.6, 0.62, 90);
        // 第一层毒挂上去时要有个「唰」的扩散，不然只看到几个小绿点
        if ((e.poisonStacks || 0) <= 1 && Math.random() < 0.55) {
          ring(e.x, e.y, 56 + lv.venom * 16, 2);
          skillSpark(e.x, e.y, 3, 'rgba(190,255,150,', 160, 4.4, 0.5, 30);
        }
      } else if (lv.venom > 0) {
        skillSpark(e.x, e.y - e.r * 0.6, 3, 'rgba(150,240,140,', 140, 4.2, 0.5, 60);
      }

      // 巨口：血线见底的敌人直接吞掉 —— 这是一条「越打越强」的正循环
      if (shipTrait === 't_maw' && !e.isBoss && !echo && e.hp > 0 && e.hp < e.maxHp * 0.18) {
        mawKill++;
        mawMul = 1 + Math.min(0.50, mawKill * 0.05);
        popText(e.x, e.y - e.r - 10, '处决 ×' + mawKill, 1, 26);
        ring(e.x, e.y, 150, 1);
        skillSpark(e.x, e.y, 9, 'rgba(255,120,170,', 270, 5, 0.42, 0);
        e.hp = 0;
        killEnemy(e);
        return;
      }

      // 顿帧分级：非致命命中不再每发都停（射速高时每发都停 = 世界几乎不走）。
      // 只有 Boss 命中、以及单发重击（≥14）才给一帧轻顿；重顿留给击杀/里程碑/升级
      if (e.hp > 0) {
        if (e.isBoss) hitStop = Math.max(hitStop, 0.024);
        else if (!echo && dmg >= 14) hitStop = Math.max(hitStop, 0.016);
        return;
      }

      killEnemy(e);
    }

    /* ---------------- 深渊·裂口 ----------------
     * 玩家上方撕开一个漩涡：把敌人往里拽、持续腐蚀；玩家冲进去则瞬间充满能。
     * 「站进去爽 / 不站进去就只是控场」—— 这是深渊这条船的独有取舍。
     * ---------------------------------------------------------- */
    function spawnRift() {
      var rx = clamp(player.x + rand(-150, 150), 90, worldW() - 90);
      var ry = clamp(player.y - rand(250, 420), 140, worldH() - 200);
      rifts.push({ x: rx, y: ry, r: 150, t: 3.6, spin: 0 });
      ring(rx, ry, 180, 1);
      skillSpark(rx, ry, 14, 'rgba(190,150,255,', 300, 6, 0.5, 0);
      shake = Math.max(shake, 4);
      sfx('wave', 0.8);
    }
    function updateRifts(dt) {
      for (var ri = rifts.length - 1; ri >= 0; ri--) {
        var rf = rifts[ri];
        rf.t -= dt;
        rf.spin += dt * 2.2;
        var ea2 = enemies.active;
        for (var ei3 = 0; ei3 < ea2.length; ei3++) {
          var en2 = ea2[ei3];
          if (!en2._active || en2.isBoss) continue;
          var dx2 = rf.x - en2.x, dy2 = rf.y - en2.y;
          var dd2 = Math.sqrt(dx2 * dx2 + dy2 * dy2) || 1;
          if (dd2 < rf.r * 1.6) {
            var pull2 = 300 * dt * (dd2 < rf.r ? 1 : 0.4);
            en2.x += dx2 / dd2 * pull2;
            en2.y += dy2 / dd2 * pull2;
          }
          if (dd2 < rf.r) {
            en2.hp -= 3.2 * dt;                 // 持续腐蚀：不走 damageEnemy，避免每帧飘字刷屏
            if (Math.random() < 0.22) skillSpark(en2.x, en2.y, 1, 'rgba(190,160,255,', 90, 3, 0.42, -40);
            if (en2.hp <= 0) killEnemy(en2);
          }
        }
        // 玩家冲进裂口 = 白送一管能量，这是它「值得冒险」的理由
        if (dist2(rf.x, rf.y, player.x, player.y) < rf.r * rf.r) {
          gainEnergy(70 * dt);
          if (Math.random() < 0.3) skillSpark(player.x, player.y, 1, 'rgba(210,180,255,', 90, 3.4, 0.4, -60);
        }
        if (rf.t <= 0) rifts.splice(ri, 1);
      }
    }

    // 灼烧扩散：只点火不直接伤害，避免和 damageEnemy 互相递归
    function fireAround(x, y, r) {
      var t2 = enemies.active.slice();
      for (var i = 0; i < t2.length; i++) {
        var t = t2[i];
        if (!t._active || t.isBoss) continue;
        if (dist2(x, y, t.x, t.y) <= r * r) {
          t.burnT = Math.max(t.burnT || 0, 2.4);
          t.burnDps = Math.max(t.burnDps || 0, 1.6);
        }
      }
    }

    // 死亡结算：从 damageEnemy 里抽出来，持续伤害（烧/毒）也要能走这条路
    var fragDepth = 0;         // 猎食碎片只炸一层，防止连锁互炸爆栈
    var flameDepth = 0;        // 灼烧 / 腐蚀的死亡连锁层数（5 级最多三层）
    function killEnemy(e) {
      if (!e._active) return;
      e.flash = 0;
      if (e.isBoss) {
        ring(e.x, e.y, 220, 1);
        burst(e.x, e.y, 46, 1, 1.8);
        burst(e.x, e.y, 30, 0, 1.4);
        shake = 26;
        hitStop = 0.12;
        // Boss 击杀：一次满档径向冲击 + 0.45 秒子弹时间 —— 这一局最重的一下
        shockPunch(1, '255,240,210');
        slowT = Math.max(slowT, 0.45);
        slowAmt = 0.35;
        sfx('killBig');
        combo += 3;
        comboT = 2.2;
        popText(e.x, e.y - 40, 'x' + combo + ' 连杀', 1, 40);
        spawnOrbs(e.x, e.y, 18, 3);
        score += 100 + prog() * 10;
        gainEnergy(20);
        bossAlive = false;
        chargeUlt(14);
        enemies.release(e);
        // Boss 就是这一关的终点线：打完直接过关（清掉残留小怪和弹幕，画面干净）。
        // 无尽模式里没有终点线，Boss 只是「每 6 波的那一场硬仗」，打完继续往下刷
        eBullets.releaseAll();
        var ra = enemies.active.slice();
        for (var qi = 0; qi < ra.length; qi++) {
          burst(ra[qi].x, ra[qi].y, 6, 0, 0.6);
          enemies.release(ra[qi]);
        }
        if (mode === 'endless') {
          endlessBoss++;
          popText(camX + W / 2, camY + H * 0.42, '第 ' + wave + ' 波 Boss 击杀', 1, 34);
          popText(camX + W / 2, camY + H * 0.42 + 46, '深渊加深：难度 ×' + Math.pow(2, endlessBoss), 1, 24);
        } else {
          stageClear();
        }
        return;
      }

      burst(e.x, e.y, e.kind === 'tube' ? 12 : 8, e.kind === 'tube' ? 1 : 0, 1);
      ring(e.x, e.y, e.kind === 'tube' ? 90 : 46, 0);
      // 猎杀者：被标记的猎物死时炸成六片碎片，片片能割到旁边的怪
      if (shipTrait === 't_hunt' && e.huntMark && fragDepth === 0) {
        fragDepth++;
        for (var fd2 = 0; fd2 < 6; fd2++) {
          var fa2 = fd2 * TAU / 6 + rand(-0.25, 0.25);
          addBolt(e.x, e.y, e.x + Math.cos(fa2) * 130, e.y + Math.sin(fa2) * 130, 'rgba(255,160,120,', 3.4, 9);
        }
        skillSpark(e.x, e.y, 11, 'rgba(255,170,130,', 360, 5.2, 0.42, 0);
        var fat = enemies.active.slice();
        for (var fj = 0; fj < fat.length; fj++) {
          var fe2 = fat[fj];
          if (!fe2._active || fe2.isBoss || fe2 === e) continue;
          if (dist2(e.x, e.y, fe2.x, fe2.y) <= 125 * 125) damageEnemy(fe2, 2.6, fe2.x, fe2.y, true);
        }
        fragDepth--;
      }
      sfx('kill', e.kind === 'tube' ? 0.9 : 0.7);
      // 顿帧分级：硬壳怪（管虫/灯笼蟹/巨蚌/海蛇）死得更有分量；普通小怪只停一丁点，
      // 否则清屏时世界会一顿一顿地卡成幻灯片
      var heavyKill = (e.kind === 'tube' || e.kind === 'crab' || e.kind === 'clam' || e.kind === 'serpent');
      hitStop = Math.max(hitStop, heavyKill ? 0.06 : 0.028);
      if (heavyKill) shockPunch(0.32, '160,240,255');
      // 连杀：1.8 秒内继续杀就累加，同时分数有微弱加成
      combo++;
      comboT = 1.8;
      // 击杀奖励按「怪物种类」分档：越硬、越难打的给得越多，
      // 否则玩家只会挑软的打，硬壳怪等于白设计
      var baseGain = 20, orbN = 2, orbV = 1, eg = 3;
      if (e.kind === 'tube') { baseGain = 40; orbN = 4; orbV = 2; eg = 6; }
      else if (e.kind === 'crab') { baseGain = 38; orbN = 3; orbV = 2; eg = 5; }
      else if (e.kind === 'urchin') { baseGain = 30; orbN = 3; orbV = 2; eg = 4; }
      else if (e.kind === 'shrimp') { baseGain = 25; eg = 4; }
      else if (e.kind === 'ray') { baseGain = 22; eg = 3; }
      score += Math.round(baseGain * (1 + Math.min(1.2, combo * 0.02)));
      if (combo === 5 || combo === 10 || combo === 20 || combo === 40 || (combo > 40 && combo % 20 === 0)) {
        // 里程碑只让常驻的连杀大字「弹一下」，不再额外飘一条字（两处同时出现会重复）
        comboPulse = 1;
        shake = Math.max(shake, 5);
        // 连杀里程碑：给一次小镜头冲击 + 轻顿帧，20/40 连越来越大
        shockPunch(Math.min(0.8, 0.42 + combo * 0.008), '255,220,160');
        hitStop = Math.max(hitStop, combo >= 20 ? 0.06 : 0.045);
      }
      // 掉光尘：吸过去的那一下是这类游戏最上瘾的地方
      spawnOrbs(e.x, e.y, orbN, orbV);
      gainEnergy(eg);
      chargeUlt(1);
      waveKills++;
      killsTotal++;

      // 深潜 6 件·猎杀洪流：杀满 8 只就拉一次深渊过载（金色弹、射速猛、弹体变大）
      if (setFx.deep >= 6) {
        setKillCnt++;
        if (setKillCnt >= 8) {
          setKillCnt = 0;
          player.overloadT = Math.max(player.overloadT, 4.5);
          shake = Math.max(shake, 14);
          ring(player.x, player.y, 230, 1);
          skillSpark(player.x, player.y, 14, 'rgba(255,196,120,', 430, 6.2, 0.5, 0);
          popText(player.x, player.y - 150, '猎杀洪流', 1, 36);
          sfx('killBig', 0.9);
        }
      }

      // 击杀给经验：小怪 1 点、Boss 一大截。一级一个技能，杀得猛就升得快
      gainExp(e.isBoss ? 30 : 1);

      // 腐蚀 3 级：被毒死的敌人往四周喷毒；5 级·终极形态：毒死连锁传染全场
      if (lv.venom >= 3 && e.poisonStacks > 0) {
        var vRad = lv.venom >= 5 ? 9999 : 110;
        var vx2 = enemies.active;
        for (var vi = 0; vi < vx2.length; vi++) {
          var vt = vx2[vi];
          if (vt === e || vt.isBoss) continue;
          if (dist2(e.x, e.y, vt.x, vt.y) <= vRad * vRad) {
            var vcap = lv.venom >= 5 ? 8 : 5;
            vt.poisonStacks = Math.min(vcap, (vt.poisonStacks || 0) + 1);
            vt.poisonT = lv.venom >= 5 ? 8 : 6;
            vt.poisonDps = lv.venom >= 5 ? 2.4 : 1.8;
          }
        }
        ring(e.x, e.y, lv.venom >= 5 ? 260 : 96, 2);
        skillSpark(e.x, e.y, 8, 'rgba(150,240,120,', 210, 5.2, 0.7, 20);
      }

      // 灼烧 3 级：烧死的敌人炸一次；4 级火烧成一片；5 级燃尽连锁三层
      if (lv.flame >= 3 && e.burnT > 0 && flameDepth < 3) {
        flameDepth++;
        var fRad = lv.flame >= 5 ? 170 : (lv.flame >= 4 ? 140 : 110);
        ring(e.x, e.y, fRad, 1);
        burst(e.x, e.y, 8, 1, 1.2);
        fireAround(e.x, e.y, fRad);
        if (lv.flame >= 5) {
          // 第三层：直接把火圈里的敌人再烧一刀，让「燃尽」真的连锁出去
          var fChain = enemies.active.slice();
          for (var fci = 0; fci < fChain.length; fci++) {
            var fce = fChain[fci];
            if (!fce._active || fce === e || fce.isBoss) continue;
            if (dist2(e.x, e.y, fce.x, fce.y) <= fRad * fRad) damageEnemy(fce, 2.2, fce.x, fce.y, true, 'flame');
          }
        }
        flameDepth--;
      }

      // 光爆流派：击杀炸一圈，第三级连锁引爆
      if (lv.burst > 0) burstExplode(e.x, e.y, lv.burst);

      // 水母分裂（低温三级后不再分裂）
      if (e.kind === 'jelly' && e.r > 32 && !(lv.frost >= 3)) {
        spawnJelly(e.x - 26, e.y, true);
        spawnJelly(e.x + 26, e.y, true);
      }
      enemies.release(e);
    }

    // 雷引套装的电弧：跳几个、每跳多少伤害都由套装件数决定，跟「电弧」技能卡互不干扰
    function thunderJump(from, jumps, dmg) {
      var used = [from];
      var lx = from.x, ly = from.y;
      for (var j = 0; j < jumps; j++) {
        var best = null, bd = 340 * 340;
        var snap = enemies.active;
        for (var i = 0; i < snap.length; i++) {
          var cand = snap[i];
          if (!cand._active || cand.isBoss || cand.y < 0) continue;
          var dup = false;
          for (var h = 0; h < used.length; h++) if (used[h] === cand) dup = true;
          if (dup) continue;
          var dd = dist2(lx, ly, cand.x, cand.y);
          if (dd < bd) { bd = dd; best = cand; }
        }
        if (!best) break;
        addBolt(lx, ly, best.x, best.y, 'rgba(190,160,255,', 4.6, 24);
        skillSpark(best.x, best.y, 4, 'rgba(205,185,255,', 230, 4.2, 0.36, 0);
        damageEnemy(best, dmg, best.x, best.y, true, 'arc');
        ring(best.x, best.y, 46, 2);
        used.push(best);
        lx = best.x; ly = best.y;
      }
    }

    // 电弧：从被击中的敌人往外跳，每次跳到最近且没被跳过的目标
    function arcChain(from, dmg) {
      var jumps = lv.arc >= 5 ? 6 : lv.arc;          // 5 级·终极形态：全场连锁 6 跳
      var chainMul = lv.arc >= 4 ? 1 : 0.45;         // 4 级起链式不再递减
      var used = [from];
      var lx = from.x, ly = from.y;
      for (var j = 0; j < jumps; j++) {
        var best = null, bd = 320 * 320;
        var snap = enemies.active;
        for (var i = 0; i < snap.length; i++) {
          var cand = snap[i];
          if (!cand._active || cand.isBoss || cand.y < 0) continue;
          var dup = false;
          for (var h = 0; h < used.length; h++) if (used[h] === cand) dup = true;
          if (dup) continue;
          var dd = dist2(lx, ly, cand.x, cand.y);
          if (dd < bd) { bd = dd; best = cand; }
        }
        if (!best) break;
        ring(lx, ly, 55, 2);
        burst(best.x, best.y, 3, 2, 0.5);
        // 电弧的「看得见」全靠这条折线：命中点之间拉一道紫色闪电
        addBolt(lx, ly, best.x, best.y, 'rgba(185,170,255,', 4.2, 26);
        skillSpark(best.x, best.y, 4, 'rgba(196,182,255,', 240, 4.2, 0.38, 0);
        // 融合·导电毒云：电弧经过的每个敌人都挂毒，毒顺着链扩散
        if (hasFuse('fu_toxicspark')) {
          best.poisonStacks = Math.min(5, (best.poisonStacks || 0) + 1);
          best.poisonT = 8;
          best.poisonDps = 3.2;
          skillSpark(best.x, best.y, 3, 'rgba(150,240,140,', 120, 3.4, 0.5, 40);
        }
        shake = Math.max(shake, 1.6);
        used.push(best);
        lx = best.x; ly = best.y;
        damageEnemy(best, dmg * (hasFuse('fu_toxicspark') ? 0.68 : chainMul), best.x, best.y, true, 'arc');
      }
    }

    // 引力 3 级·质变：中心压到临界直接引爆；4/5 级越炸越大
    function gravityImplode() {
      var gx = player.x, gy = player.y - 300;
      var gr = lv.gravity >= 5 ? 240 : (lv.gravity >= 4 ? 180 : 120);
      var gdmg = lv.gravity >= 5 ? 6.5 : (lv.gravity >= 4 ? 5.0 : 4.0);
      ring(gx, gy, gr * 0.9, 1);
      burst(gx, gy, 12, 2, 1.2);
      skillSpark(gx, gy, 12, 'rgba(190,160,255,', 380, 5.6, 0.5, 0);
      shake = Math.max(shake, 6);
      var list = enemies.active.slice();
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        if (!t._active || t.isBoss) continue;
        if (dist2(gx, gy, t.x, t.y) <= gr * gr) damageEnemy(t, gdmg, gx, gy, true, 'phys');
      }
    }

    // 光爆：以击杀点为圆心炸一片，三级开始连锁引爆（4 级两层、5 级三层，防爆栈）
    var burstDepth = 0;
    function burstExplode(x, y, levelV) {
      var maxChain = levelV >= 5 ? 3 : (levelV >= 4 ? 2 : (levelV >= 3 ? 1 : 0));
      if (burstDepth >= maxChain) return;
      burstDepth++;
      var radius = levelV >= 5 ? 240 : (levelV >= 4 ? 180 : (levelV >= 3 ? 140 : (levelV >= 2 ? 95 : 60)));
      var dm = levelV >= 5 ? 2.0 : (levelV >= 4 ? 1.6 : (levelV >= 2 ? 1.5 : 1.0));
      ring(x, y, radius * 0.85, 1);
      burst(x, y, 10, 1, 1.1);
      // 光爆的「看得见」：一个十字星芒 + 一圈金色火花，炸开的感觉比单环强得多
      addBolt(x - radius * 0.55, y, x + radius * 0.55, y, 'rgba(255,235,175,', 2.6, 0);
      addBolt(x, y - radius * 0.55, x, y + radius * 0.55, 'rgba(255,235,175,', 2.6, 0);
      skillSpark(x, y, 16, 'rgba(255,226,150,', 480, 5.5, 0.46, 0);
      shake = Math.max(shake, 5);
      var targets = enemies.active.slice();
      for (var i = 0; i < targets.length; i++) {
        var t = targets[i];
        if (!t._active || t.isBoss) continue;
        if (dist2(x, y, t.x, t.y) <= radius * radius) {
          damageEnemy(t, dm, t.x, t.y, true);  // 三级靠这次递归形成连锁
        }
      }
      burstDepth--;
    }

    // 点到线段距离的平方（激光贯穿判定）
    function segDist2(px, py, x1, y1, x2, y2) {
      var dx = x2 - x1, dy = y2 - y1;
      var t = ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy || 1);
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      var qx = x1 + dx * t, qy = y1 + dy * t;
      return (px - qx) * (px - qx) + (py - qy) * (py - qy);
    }

    // 激光：朝最近的敌人打一条贯穿光束，线上的全中（这是《向僵尸开炮》最好用的一条清线手段）
    function fireLaser() {
      var tgt = nearestEnemy();
      laserAng = tgt ? Math.atan2(tgt.y - player.y, tgt.x - player.x) : -Math.PI / 2;
      // 4 级起加第二束、5 级三向扫射：光柱数量本身就该是「能看出来的质变」
      var spread = lv.laser >= 5 ? 0.46 : (lv.laser >= 4 ? 0.34 : 0);
      var angs = [laserAng];
      if (lv.laser >= 4) { laserAng2 = laserAng - spread; angs.push(laserAng2); }
      if (lv.laser >= 5) { laserAng3 = laserAng + spread; angs.push(laserAng3); }
      laserFx = 1;
      var len = 1100;
      var dmg = lv.laser >= 3 ? 5.5 : (lv.laser >= 2 ? 4.5 : 3);
      var halfW = lv.laser >= 2 ? 26 : 16;
      var list = enemies.active.slice();
      for (var bi = 0; bi < angs.length; bi++) {
        var ex = player.x + Math.cos(angs[bi]) * len;
        var ey = player.y + Math.sin(angs[bi]) * len;
        for (var i = 0; i < list.length; i++) {
          var e = list[i];
          if (!e._active) continue;
          var rr = e.r + halfW;
          if (segDist2(e.x, e.y, player.x, player.y, ex, ey) <= rr * rr) {
            damageEnemy(e, dmg, e.x, e.y, true);
            if (lv.laser >= 3) {
              ring(e.x, e.y, 52, 0);
              burst(e.x, e.y, 4, 0, 0.7);
              skillSpark(e.x, e.y, 2, 'rgba(200,245,255,', 150, 3.4, 0.36, 0);
            }
          }
        }
      }
      shake = Math.max(shake, 3);
    }

    // 漏怪扣命：敌人从屏幕底部跑掉也掉一条命。
    // 这是塔防类的经典规则（《向僵尸开炮》的僵尸到家扣血），也是「火力跟不上就必输」的唯一明确失败线。
    // 之前敌人飞到底部只是悄然消失 → 打到后期杀不完也死不了，一局能被无限拖长。
    function leakEnemy(en) {
      // 漏怪先啃「防线」，防线破了才扣命。前两波热机期连命都不扣，只啃防线。
      // 一只小怪的啃食量按它自己的血量走：一只 20 血的怪和一只 200 血的怪不该一个价
      var warm = wave <= 2;
      var bite = en.isBoss ? 55 : Math.min(30, 7 + (en.maxHp || 0) / 6);
      leakCnt++;
      guard -= bite;
      guardHit = 0.35;
      player.hurtFlash = 0.6;
      shake = Math.max(shake, 11);
      redFlash = 0.45;
      sfx('hurt');
      burst(en.x, camY + H - 16, 10, 1, 0.9);
      popText(en.x, camY + H - 110, '防线 −' + Math.round(bite), 1, 30);
      // 铁壁 5 件·反震：啃防线的这只怪自己吃 2.5 倍啃食量，啃到死也算它的
      if (setFx.iron >= 5 && !en.isBoss) {
        en.hp -= bite * 2.5;
        ring(en.x, H - 70, 105, 1);
        skillSpark(en.x, H - 70, 6, 'rgba(150,220,255,', 240, 4.6, 0.42, 0);
        shake = Math.max(shake, 6);
        if (en.hp <= 0) { killEnemy(en); return; }
      }
      enemies.release(en);
      if (guard <= 0) {
        // 铁壁 6 件·防线重铸：这一下不扣命，改成把防线拉回 60%，顺手清一波弹幕
        if (setFx.iron >= 6 && setIronSave > 0) {
          setIronSave--;
          guard = guardMax * 0.6;
          guardHit = 0.8;
          shake = Math.max(shake, 16);
          ring(player.x, player.y, 250, 1);
          skillSpark(player.x, player.y, 12, 'rgba(150,225,255,', 400, 5.6, 0.5, 0);
          eBullets.releaseAll();
          popText(player.x, player.y - 130, '防线重铸（剩 ' + setIronSave + ' 次）', 1, 32);
          sfx('killBig', 0.85);
          return;
        }
        // 防线破了：整修一次（回满），并扣 1 条命
        guard = guardMax;
        guardHit = 0.8;
        shake = Math.max(shake, 20);
        ring(player.x, player.y, 220, 1);
        if (!warm) player.lives--;
        popText(player.x, player.y - 130, warm ? '防线整修（热机期）' : '防线被破 −1 命', 1, 32);
        if (player.lives <= 0) {
          player.lives = 0;
          burst(player.x, player.y, 40, 1, 2.0);
          ring(player.x, player.y, 260, 1);
          gameOver();
        }
      }
    }

    // Boss 突破防线：只扣命，不掉血条逻辑之外的任何东西
    function loseLife(reason) {
      player.lives--;
      player.hurtFlash = 1;
      shake = Math.max(shake, 16);
      redFlash = 0.6;
      sfx('hurt');
      popText(player.x, player.y - 120, reason + ' -1 命', 1, 30);
      if (player.lives <= 0) {
        player.lives = 0;
        burst(player.x, player.y, 40, 1, 2.0);
        ring(player.x, player.y, 260, 1);
        gameOver();
      }
    }

    function hurtPlayer() {
      player.lives--;
      player.invuln = CFG.invuln;
      player.hurtFlash = 1;
      shake = 18;
      hitStop = 0.09;
      sfx('hurt');
      redFlash = 0.55;
      burst(player.x, player.y, 16, 1, 1.1);
      ring(player.x, player.y, 120, 1);
      // 深潜者：受伤就把潮汐蓄力清零，躲得干净才吃得到那 +25%
      if (shipTrait === 't_deep') { tideT = 0; tideMul = 1; }
      if (player.lives <= 0) {
        player.lives = 0;
        burst(player.x, player.y, 40, 1, 2.0);
        ring(player.x, player.y, 260, 1);
        gameOver();
      }
    }

    /* ------------------------------------------------------------------ *
     * 绘制
     * ------------------------------------------------------------------ */
    function roundRect(x, y, w, h, r, fill) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    }

    function drawGlow(spr, x, y, r, a) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = a;
      ctx.drawImage(spr, x - r, y - r, r * 2, r * 2);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    var bgGrad = null, bgGradH = 0;
    var bgVig = null, bgVigH = 0;
    var bgScrim = null, bgScrimH = 0;

    /* 冲刺脉动：每 6.5 秒来一次「猛推」，镜头随之拉近、粒子随之加速。
     * 匀速的画面人是感觉不出前进的，必须有快慢对比。 */
    function rushAmt() {
      var cyc = time % 6.5;
      return cyc < 1.8 ? (1 - cyc / 1.8) : 0;
    }

    function renderBackground() {
      var art = bgArt();
      var artOn = !!(art && art.ok && art.el);
      if (typeof window !== 'undefined' && window.__bgdbg) {
        ctx.fillStyle = '#ff0';
        ctx.font = 'bold 22px monospace';
        ctx.textAlign = 'left';
        ctx.fillText('BG ok=' + (art ? art.ok : 'x') + ' el=' + (art && art.el ? (art.el.complete + '/' + art.el.naturalWidth) : 0)
          + ' src=' + (art ? art.src : '-'), 12, 210);
      }

      if (!artOn) {
        if (!bgGrad || bgGradH !== H) {
          bgGrad = ctx.createLinearGradient(0, 0, 0, H);
          bgGrad.addColorStop(0, '#0f4145');
          bgGrad.addColorStop(0.31, '#07232a');
          bgGrad.addColorStop(0.72, '#03151a');
          bgGrad.addColorStop(1, '#01090b');
          bgGradH = H;
        }
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);
      } else {
        /* 整图铺满：缓慢的呼吸推拉 + 极轻的横纵向漂移。
         * 缩放始终 >1，所以怎么漂都不会露出边。 */
        ctx.fillStyle = '#020a12';
        ctx.fillRect(0, 0, W, H);
        /* 横屏等比 cover：原图是 9:16 竖图，直接拉伸铺满 W×H 会把纹理横向拉宽、细节放大得不成比例。
         * 改成按短边等比放大后居中裁切，配一点缓慢呼吸与漂移（漂移量收在裁切余量内，不露边）。 */
        var iw = art.el.naturalWidth || art.el.width || 900;
        var ih = art.el.naturalHeight || art.el.height || 1600;
        var cov = Math.max(W / iw, H / ih);
        var bz = 1.150 + Math.sin(time * 0.55) * 0.018 + Math.sin(time * 1.55) * 0.007 + rushAmt() * 0.028;
        var bwx = iw * cov * bz, bhx = ih * cov * bz;
        /* 大地图视差：相机在地图里挪到哪，背景就跟着偏到哪（映射到裁切余量内，永不露边）。
         * 玩家跑一整张地图，背景会从一头缓缓滑到另一头——「地图很大」这件事是靠它说出来的 */
        var nx = 0, ny = 0;
        if (state !== 'ready') {
          nx = clamp((camX + SCRW / BZ * 0.5) / (SCRW / BZ * MAPK) - 0.5, -0.5, 0.5) * 2;
          ny = clamp((camY + SCRH / BZ * 0.5) / (SCRH / BZ * MAPK) - 0.5, -0.5, 0.5) * 2;
        }
        var bx2 = (W - bwx) * 0.5 - nx * (bwx - W) * 0.46 + Math.sin(time * 0.11) * W * 0.008;
        /* 竖图取景锚点 0.20：横屏裁出的横带落在「顶部光束 + 峡谷上层」——
         * 这一段是整张图最亮的部分。0.30 会裁到峡谷中下段（岩壁转暗、海床发黑） */
        var by2 = -(bhx - H) * 0.20 - ny * (bhx - H) * 0.34 + (Math.sin(time * 0.16 + 1.3) * 0.014 + Math.sin(time * 0.55 + 1.2) * 0.005) * (bhx - H);
        ctx.drawImage(art.el, bx2, by2, bwx, bhx);
        // 运动拖影：把同一张图往下错开一点点、很淡地再铺一层，等于给整个画面加一层「速度残影」
        ctx.globalAlpha = 0.09 + rushAmt() * 0.11;
        ctx.drawImage(art.el, bx2, by2 + 10 + rushAmt() * 8, bwx, bhx);
        ctx.globalAlpha = 1;
        // 统一压暗压蓝：素材本身偏亮，压过之后敌弹/我方才跳得出来
        ctx.fillStyle = 'rgba(' + art.gradeCol + ',' + art.grade + ')';
        ctx.fillRect(0, 0, W, H);
        // 上下各自压一道：顶端是敌机进场口，底端是自机/防线，两头都不能被背景的高光吃掉
        if (!bgScrim || bgScrimH !== H) {
          bgScrim = ctx.createLinearGradient(0, 0, 0, H);
          bgScrim.addColorStop(0, 'rgba(1,7,14,0.44)');
          bgScrim.addColorStop(0.24, 'rgba(1,7,14,0.06)');
          bgScrim.addColorStop(0.66, 'rgba(1,7,14,0.06)');
          bgScrim.addColorStop(1, 'rgba(1,5,10,0.52)');
          bgScrimH = H;
        }
        ctx.fillStyle = bgScrim;
        ctx.fillRect(0, 0, W, H);
        // 中央再压一道暗芯，保证弹幕区永远是画面里最暗的地方
        var core = ctx.createRadialGradient(W * 0.5, H * 0.5, H * 0.10, W * 0.5, H * 0.5, H * 0.62);
        core.addColorStop(0, 'rgba(0,6,12,0.22)');
        core.addColorStop(0.6, 'rgba(0,6,12,0.10)');
        core.addColorStop(1, 'rgba(0,6,12,0)');
        ctx.fillStyle = core;
        ctx.fillRect(0, 0, W, H);

        /* 水雾带：画面里唯一「大块慢速位移」的东西。
         * 岩壁不动、粒子太小，缺了这一层，镜头就像定死在原地。 */
        for (var fg5 = 0; fg5 < fogB.length; fg5++) {
          var fo5 = fogB[fg5];
          ctx.save();
          ctx.translate(fo5.x + Math.sin(fo5.ph) * 24, fo5.y);
          ctx.scale(1, fo5.sq);
          drawGlow(glowCyan, 0, 0, fo5.r, fo5.a);
          ctx.restore();
        }

        /* 悬浮微粒：三层不同速度往上飘。
         * 位图是静止的，这层「水在流」的小颗粒是画面还在动的关键。 */
        ctx.globalCompositeOperation = 'lighter';
        for (var du = 0; du < 46; du++) {
          var dep = 1 + (du % 3) * 0.65;               // 越靠前的层飘得越快越大
          var dx3 = ((du * 131.7 + Math.sin(seaT * 0.7 + du * 1.7) * 46) % (W + 60)) - 30;
          var dy3 = H + 30 - ((seaT * (34 * dep) + du * 79) % (H + 90));
          var dr3 = (1.1 + (du % 4) * 0.55) * dep * 0.9;
          ctx.fillStyle = 'rgba(170,235,255,' + (0.10 + (du % 3) * 0.045) + ')';
          ctx.beginPath();
          ctx.arc(dx3, dy3, dr3, 0, TAU);
          ctx.fill();
        }
        ctx.globalCompositeOperation = 'source-over';
      }

      // 元素环境光：同一套背景，换一关就是换一个世界
      // 第 1 关青白、第 2 关火橙、第 3 关冰蓝、第 4 关雷紫，循环
      var ambCol = ELEMS[stageWeak].col;
      var amb = ctx.createRadialGradient(W * 0.5, -H * 0.12, 40, W * 0.5, H * 0.34, H * 0.95);
      amb.addColorStop(0, ambCol + (artOn ? '0.12)' : '0.32)'));
      amb.addColorStop(0.5, ambCol + (artOn ? '0.04)' : '0.10)'));
      amb.addColorStop(1, ambCol + '0)');
      ctx.fillStyle = amb;
      ctx.fillRect(0, 0, W, H);

      if (!artOn) {
      /* 位图还没就绪时只留「水」：渐层 + 远影 + 水流带 + 鱼群 + 微粒 + 雾。
       * 原来那层三角礁石（seaFar）已经删掉——它是纯多边形，一帧都不能露。 */

      // 远洋巨影：极淡的巨大轮廓在深处漂过，给画面「深」和「大」的尺度感
      // 做得很淡：它是氛围，不是石头。太实就把敌人压住了
      for (var sh2 = 0; sh2 < 2; sh2++) {
        var shx = W * (0.12 + sh2 * 0.62) + Math.sin(time * 0.09 + sh2 * 2) * W * 0.16;
        var shy = H * (0.48 + sh2 * 0.17) + Math.cos(time * 0.11 + sh2) * H * 0.04;
        var shg = ctx.createRadialGradient(shx, shy, 8, shx, shy, 260 + sh2 * 40);
        shg.addColorStop(0, 'rgba(0,12,14,0.15)');
        shg.addColorStop(0.6, 'rgba(0,12,14,0.07)');
        shg.addColorStop(1, 'rgba(0,12,14,0)');
        ctx.fillStyle = shg;
        ctx.beginPath();
        ctx.ellipse(shx, shy, 220 + sh2 * 70, 104 + sh2 * 30, 0.3 - sh2 * 0.5, 0, TAU);
        ctx.fill();
      }

      /* ---- 视差 2/4：水流带 ----
       * 整屏极淡的横向波纹缓缓下移。它是「水」而不是「雾」的关键 */
      ctx.lineWidth = 2;
      for (var cb = 0; cb < 5; cb++) {
        var cy = ((seaT * 46 + cb * (H / 5)) % (H + 160)) - 80;
        ctx.strokeStyle = 'rgba(120,225,215,' + (0.05 + (cb % 2) * 0.022) + ')';
        ctx.beginPath();
        for (var cx = -20; cx <= W + 20; cx += 60) {
          var cyy = cy + Math.sin(cx * 0.012 + seaT * 0.8 + cb) * 16;
          if (cx === -20) ctx.moveTo(cx, cyy); else ctx.lineTo(cx, cyy);
        }
        ctx.stroke();
      }

      // 鱼群：横向洄游 + 轻微下坠。前排带头的那条画大一点，队形才不是一堆等大的点
      for (var fs = 0; fs < seaFish.length; fs++) {
        var sch = seaFish[fs];
        for (var fn = 0; fn < sch.n; fn++) {
          var fx = sch.x + (sch.dir > 0 ? 1 : -1) * fn * sch.size * 2.1;
          var fy = sch.y + Math.sin(seaT * 1.6 + sch.ph + fn * 0.8) * sch.size * 0.9
                 + (fn % 2 ? sch.size * 0.8 : -sch.size * 0.6);
          var sz2 = sch.size * (fn === 0 ? 1.15 : 1);
          ctx.fillStyle = 'rgba(120,205,210,' + (sch.a * (fn === 0 ? 1 : 0.8)) + ')';
          ctx.beginPath();
          ctx.ellipse(fx, fy, sz2, sz2 * 0.42, 0, 0, TAU);
          ctx.fill();
          ctx.beginPath();
          ctx.moveTo(fx - sch.dir * sz2 * 1.0, fy);
          ctx.lineTo(fx - sch.dir * sz2 * 1.9, fy - sz2 * 0.55);
          ctx.lineTo(fx - sch.dir * sz2 * 1.9, fy + sz2 * 0.55);
          ctx.closePath();
          ctx.fill();
        }
      }

      /* 海藻那层也删了：它和三角礁石是一套「多边形凑场景」的做法，
       * 位图没到位时宁可只有水，也不要一堆硬边几何。 */

      }   // —— 位图背景时不画这些程序化的岩塔/水流/鱼/海藻

      // 水面透光：预渲染软边光柱，缓慢摆动（加了一束细的，让光束有层次）
      ctx.globalCompositeOperation = 'lighter';
      for (var i = 0; i < 4; i++) {
        if (artOn && i === 3) continue;
        var bx = W * (0.14 + i * 0.24) + Math.sin(time * 0.22 + i * 1.7) * (30 + i * 6);
        var bw = (i === 3 ? 240 : 380) + i * 120;
        var bh = H * (0.76 + (i % 3) * 0.05);
        var rot = (i - 1.5) * 0.075 + Math.sin(time * 0.16 + i) * 0.024;
        ctx.save();
        ctx.translate(bx, -50);
        ctx.rotate(rot);
        // 有位图背景时光柱只做「在动」的提示，不能抢素材里原有的光
        ctx.globalAlpha = (artOn ? 0.11 : 0.27) + 0.055 * Math.sin(time * 0.5 + i * 2);
        ctx.drawImage(beamSprite, -bw / 2, 0, bw, bh);
        ctx.restore();
      }
      // 水面焦散：上三分之一几条宽而淡的游动光纹，水才像有水面的光
      for (var cz = 0; cz < 3; cz++) {
        var cBase = H * (0.10 + cz * 0.075);
        var cph = seaT * (0.6 + cz * 0.2) + cz * 2;
        ctx.strokeStyle = 'rgba(150,240,235,' + (0.05 - cz * 0.009) + ')';
        ctx.lineWidth = 16 - cz * 4;
        ctx.beginPath();
        for (var cx2 = -40; cx2 <= W + 40; cx2 += 60) {
          var cy3 = cBase + Math.sin(cx2 * 0.009 + cph) * 26 + Math.sin(cx2 * 0.023 + cph * 1.7) * 10;
          if (cx2 === -40) ctx.moveTo(cx2, cy3); else ctx.lineTo(cx2, cy3);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';

      /* ---- 前进感：三层流光 + 近景散焦 ----
       * 头亮尾暗：每条拆成两段画，前半段更亮，读起来像「被速度拉长」的粒子轨迹，
       * 而不是一根静止的白线。 */
      ctx.globalCompositeOperation = 'lighter';
      for (var fl5 = 0; fl5 < flow.length; fl5++) {
        var ff5 = flow[fl5];
        var fxx = ff5.x + Math.sin(seaT * 0.7 + ff5.y * 0.012) * 5;
        if (ff5.lk === 0) {
          // 最远那层太淡，一段就够（省几百次 stroke，手机上跑得动）
          ctx.strokeStyle = 'rgba(180,245,255,' + ff5.a.toFixed(3) + ')';
          ctx.lineWidth = ff5.w;
          ctx.beginPath();
          ctx.moveTo(fxx, ff5.y);
          ctx.lineTo(fxx, ff5.y + ff5.len);
          ctx.stroke();
        } else {
          // 尾巴（后半段，暗）
          ctx.strokeStyle = 'rgba(180,245,255,' + (ff5.a * 0.55).toFixed(3) + ')';
          ctx.lineWidth = ff5.w;
          ctx.beginPath();
          ctx.moveTo(fxx, ff5.y + ff5.len * 0.45);
          ctx.lineTo(fxx, ff5.y + ff5.len);
          ctx.stroke();
          // 头（前半段，亮）
          ctx.strokeStyle = 'rgba(215,255,255,' + ff5.a.toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(fxx, ff5.y);
          ctx.lineTo(fxx, ff5.y + ff5.len * 0.45);
          ctx.stroke();
        }
      }
      // 近景散焦：大颗柔光从画面两侧快速掠过，给「贴着镜头飞」的深度
      for (var bk5 = 0; bk5 < bokeh.length; bk5++) {
        var bo5 = bokeh[bk5];
        drawGlow(glowCyan, bo5.x, bo5.y, bo5.r * 2.2, bo5.a);
      }
      ctx.globalCompositeOperation = 'source-over';

      /* ---- 视差 4/4：速度线 + 气泡（最快） ----
       * 这两层是「航速」的直接来源：往下甩得比任何东西都快，眼睛立刻读到「在往前开」 */
      ctx.globalCompositeOperation = 'lighter';
      for (var sk3 = 0; sk3 < seaStreak.length; sk3++) {
        var st3 = seaStreak[sk3];
        // 速度线沿「中心放射」方向拉：越靠边越斜，眼睛会自动读成「往深处冲」的透视
        var sl3 = (st3.x - W * 0.5) / W * 0.66;
        var hy3 = st3.y, hx3 = st3.x, tl3 = st3.len;
        ctx.lineWidth = st3.w;
        for (var sg3 = 0; sg3 < 3; sg3++) {
          var a3 = st3.a * (0.20 + 0.80 * (sg3 + 1) / 3) * (1 + rushAmt() * 4);   // 尾淡头亮，冲刺时拉亮
          ctx.strokeStyle = 'rgba(168,240,252,' + a3.toFixed(3) + ')';
          ctx.beginPath();
          ctx.moveTo(hx3 - sl3 * tl3 * (1 - sg3 / 3), hy3 - tl3 * (1 - sg3 / 3));
          ctx.lineTo(hx3 - sl3 * tl3 * (1 - (sg3 + 1) / 3), hy3 - tl3 * (1 - (sg3 + 1) / 3));
          ctx.stroke();
        }
      }
      for (var b3 = 0; b3 < seaBub.length; b3++) {
        var bub = seaBub[b3];
        var bxo = bub.x + Math.sin(seaT * 1.3 + bub.ph) * bub.sw;
        ctx.strokeStyle = 'rgba(195,250,250,0.17)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(bxo, bub.y, bub.r, 0, TAU);
        ctx.stroke();
        ctx.fillStyle = 'rgba(210,255,255,0.10)';
        ctx.beginPath();
        ctx.arc(bxo - bub.r * 0.3, bub.y - bub.r * 0.35, bub.r * 0.35, 0, TAU);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';

      // 上升气泡（原有：成串往上飘的那批，保留作为静态海水的第二层）
      for (var bz = 0; bz < 9; bz++) {
        var bxx = (bz * 137.5 + time * (7 + bz)) % (W + 40) - 20;
        var byy = H - ((time * (26 + bz * 5) + bz * 190) % (H + 120)) + 40;
        ctx.fillStyle = 'rgba(160,235,235,' + (0.10 + (bz % 3) * 0.05) + ')';
        ctx.beginPath();
        ctx.arc(bxx + Math.sin(byy * 0.02 + bz) * 8, byy, 2.6 + (bz % 3), 0, TAU);
        ctx.fill();
      }

      // 海沟岩壁剪影（位图背景时素材自带前景，不再叠一层黑多边形）
      if (!artOn) {
        for (var r = 0; r < rocks.length; r++) {
          var pts = rocks[r];
          ctx.beginPath();
          ctx.moveTo(-20, H + 20);
          for (var k = 0; k < pts.length; k++) {
            ctx.lineTo(pts[k].x, pts[k].y + r * 10);
          }
          ctx.lineTo(W + 20, H + 20);
          ctx.closePath();
          ctx.fillStyle = 'rgba(2,8,10,' + (0.55 + r * 0.15) + ')';
          ctx.fill();
        }
      }

      // 浮游发光生物
      for (var fi = 0; fi < floaters.length; fi++) {
        var f = floaters[fi];
        var tw = 0.55 + 0.45 * Math.sin(f.tw);
        drawGlow(glowCyan, f.x, f.y, f.r * 6, 0.22 * tw);
        ctx.fillStyle = 'rgba(190,255,240,' + (0.5 * tw) + ')';
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r * 0.7, 0, TAU);
        ctx.fill();
      }

      // 暗角：把视线压回中央，同时让边缘的速度线有「出画」的消失感
      if (!bgVig || bgVigH !== H) {
        bgVig = ctx.createRadialGradient(W * 0.5, H * 0.46, H * 0.34, W * 0.5, H * 0.46, H * 0.86);
        bgVig.addColorStop(0, 'rgba(0,0,0,0)');
        bgVig.addColorStop(0.72, 'rgba(1,6,8,0.26)');
        bgVig.addColorStop(1, 'rgba(0,3,4,0.55)');
        bgVigH = H;
      }
      ctx.fillStyle = bgVig;
      ctx.fillRect(0, 0, W, H);
    }

    /* ---------------- 玩家 ---------------- */
    /* ---------------- 机体：五艘船各有自己的壳 ----------------
       越贵越复杂：深潜者是最朴素的单人圆舱，深渊是三层环甲 + 三根诱饵秆 + 环绕光点。
       共同点：尾焰颜色跟随弹道色系，中间的诱饵灯亮度永远等于过载槽进度（这条是玩法反馈，不能丢）。 */

    // 装备页立绘也用同一套机体：把过载槽伪造一个值进去，其它参数照常
    var previewEnergy = null, previewOver = false;
    function hullEnergy() { return previewEnergy !== null ? previewEnergy : player.energy / CFG.energyMax; }
    function hullOver() { return previewEnergy !== null ? previewOver : player.overloadT > 0; }
    function hullForGun(gun) {
      // 有位图立绘就画图，没有才走下面的代码机体
      // 碎片舰先按「这艘船自己的立绘」取，常规船照旧按弹道分
      var curSh3 = (typeof shipNow === 'function') ? shipNow() : null;
      var si;
      if (curSh3 && curSh3.artIdx !== undefined) si = curSh3.artIdx;
      else si = gun === 'spread' ? 1 : gun === 'homing' ? 2 : gun === 'heavy' ? 3 : gun === 'beam' ? 4 : 0;
      if (drawShipArt(si)) return;
      if (gun === 'spread') hullHunt();
      else if (gun === 'homing') hullLamp();
      else if (gun === 'heavy') hullMaw();
      else if (gun === 'beam') hullAbyss();
      else hullDeep();
    }

    // 尾焰：束数 / 长度 / 张开 / 粗细由船决定，带一点随机抖动
    function hullThrust(col, n, len, spread, wid) {
      for (var i = 0; i < n; i++) {
        var t = n === 1 ? 0 : (i / (n - 1) - 0.5);
        var ox = t * spread;
        var fl = 0.75 + 0.25 * Math.sin(time * 9.5 + i * 2.1);
        ctx.strokeStyle = col;
        ctx.lineWidth = wid;
        ctx.beginPath();
        ctx.moveTo(ox, 30);
        ctx.quadraticCurveTo(ox * 1.25, 30 + len * 0.5, ox * 0.85 + Math.sin(time * 7 + i) * 7, 30 + len * fl);
        ctx.stroke();
      }
    }

    // 诱饵灯：秆高与灯径按船不同，亮度永远 = 过载槽
    function hullLure(bx, by, cx, cy, lampR, col, stemCol, stemW) {
      var elv = hullEnergy();
      var ovOn = hullOver();
      ctx.strokeStyle = stemCol;
      ctx.lineWidth = stemW;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.quadraticCurveTo((bx + cx) / 2 + 10, by - 42, cx, cy);
      ctx.stroke();
      var r = lampR + (ovOn ? 8 : 0) + elv * 4;
      drawGlow(glowOrange, cx, cy, r * 3.4, 0.32 + elv * 0.55);
      ctx.fillStyle = col.replace('ALPHA', (0.34 + elv * 0.66).toFixed(2));
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.fill();
      if (ovOn || elv > 0.9) drawGlow(glowWhite, cx, cy, r + 4, 0.45);
    }

    // ① 深潜者：单人圆舱，最朴素的那台
    function hullDeep() {
      drawGlow(glowCyan, 0, 58, 66, 0.38);
      hullThrust('rgba(120,255,230,0.35)', 3, 74, 30, 4);
      var body = ctx.createLinearGradient(-60, -40, 60, 50);
      body.addColorStop(0, '#22343a');
      body.addColorStop(0.38, '#a9c0c4');
      body.addColorStop(0.62, '#5b7379');
      body.addColorStop(1, '#16232a');
      ctx.fillStyle = body;
      ctx.beginPath();
      ctx.ellipse(0, 0, 62, 46, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(140,255,235,0.55)';
      ctx.lineWidth = 3;
      ctx.stroke();
      for (var s = 0; s < 2; s++) {
        var sx = s ? 1 : -1;
        ctx.fillStyle = '#2c4046';
        ctx.beginPath();
        ctx.ellipse(sx * 52, 10, 15, 20, sx * 0.2, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(120,255,225,0.35)';
        ctx.lineWidth = 2;
        ctx.stroke();
        drawGlow(glowCyan, sx * 52, 26, 22, 0.45);
      }
      var glass = ctx.createRadialGradient(-10, -18, 4, 0, -10, 46);
      glass.addColorStop(0, 'rgba(215,255,250,0.98)');
      glass.addColorStop(0.45, 'rgba(80,225,210,0.8)');
      glass.addColorStop(1, 'rgba(8,58,64,0.92)');
      ctx.fillStyle = glass;
      ctx.beginPath();
      ctx.ellipse(0, -12, 42, 32, 0, Math.PI, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(225,255,250,0.55)';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = 'rgba(235,255,252,0.5)';
      ctx.beginPath();
      ctx.ellipse(-14, -22, 11, 7, -0.5, 0, TAU);
      ctx.fill();
      hullLure(0, -36, -12, -104, 13, 'rgba(255,190,120,ALPHA)', 'rgba(190,235,230,0.75)', 4);
    }

    // ② 猎杀者：楔形箭头机 + 两根前叉獠牙，像捕食的鱼
    function hullHunt() {
      drawGlow(glowOrange, 0, 56, 58, 0.32);
      hullThrust('rgba(255,172,92,0.42)', 2, 62, 26, 4.5);
      var g = ctx.createLinearGradient(-52, -64, 52, 44);
      g.addColorStop(0, '#3b2a20');
      g.addColorStop(0.42, '#c2ab97');
      g.addColorStop(0.68, '#7a6250');
      g.addColorStop(1, '#241a14');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(0, -64);
      ctx.lineTo(46, 4);
      ctx.lineTo(30, 42);
      ctx.lineTo(0, 32);
      ctx.lineTo(-30, 42);
      ctx.lineTo(-46, 4);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,190,126,0.65)';
      ctx.lineWidth = 3;
      ctx.stroke();
      // 前叉：两根往前伸的獠牙
      for (var s2 = 0; s2 < 2; s2++) {
        var sd = s2 ? 1 : -1;
        ctx.strokeStyle = 'rgba(255,228,186,0.8)';
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(sd * 30, -4);
        ctx.quadraticCurveTo(sd * 54, -32, sd * 42, -68);
        ctx.stroke();
        drawGlow(glowOrange, sd * 42, -68, 16, 0.6);
      }
      // 观瞄缝
      ctx.fillStyle = 'rgba(255,132,62,0.92)';
      ctx.beginPath();
      ctx.moveTo(-17, -10);
      ctx.lineTo(17, -10);
      ctx.lineTo(12, 10);
      ctx.lineTo(-12, 10);
      ctx.closePath();
      ctx.fill();
      drawGlow(glowOrange, 0, -2, 30, 0.55);
      ctx.strokeStyle = 'rgba(255,240,210,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(-17, -10);
      ctx.lineTo(17, -10);
      ctx.stroke();
      hullLure(0, -52, -14, -100, 11, 'rgba(255,200,140,ALPHA)', 'rgba(255,206,150,0.7)', 3.4);
    }

    // ③ 灯鲸：胖鲸身 + 摆动的胸鳍尾鳍 + 顶上一颗大灯笼
    function hullLamp() {
      drawGlow(glowPurple, 0, 52, 74, 0.34);
      hullThrust('rgba(190,132,255,0.44)', 3, 56, 40, 5);
      // 尾鳍拍动
      var wag = Math.sin(time * 3.2);
      ctx.fillStyle = 'rgba(112,80,168,0.8)';
      ctx.beginPath();
      ctx.ellipse(wag * 6, 50, 28, 17, wag * 0.25, 0, TAU);
      ctx.fill();
      // 身体
      var g = ctx.createRadialGradient(-16, -18, 6, 0, 6, 78);
      g.addColorStop(0, 'rgba(226,196,255,0.95)');
      g.addColorStop(0.5, 'rgba(146,104,214,0.92)');
      g.addColorStop(1, 'rgba(46,26,76,0.96)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(0, 0, 70, 50, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(214,170,255,0.6)';
      ctx.lineWidth = 3;
      ctx.stroke();
      // 胸鳍
      for (var pf = 0; pf < 2; pf++) {
        var pfd = pf ? 1 : -1;
        ctx.fillStyle = 'rgba(150,110,216,0.72)';
        ctx.beginPath();
        ctx.ellipse(pfd * 64, 14, 20, 9, pfd * (0.5 + 0.18 * wag), 0, TAU);
        ctx.fill();
      }
      // 嘴缝 + 两眼
      ctx.strokeStyle = 'rgba(238,208,255,0.55)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(-34, -18);
      ctx.quadraticCurveTo(0, -8, 34, -18);
      ctx.stroke();
      drawGlow(glowPurple, -22, -26, 15, 0.85);
      drawGlow(glowPurple, 22, -26, 15, 0.85);
      // 背脊发光点
      for (var dp = 0; dp < 4; dp++) {
        drawGlow(glowPurple, -30 + dp * 20, 16 + Math.sin(time * 2 + dp) * 3, 8, 0.5);
      }
      hullLure(0, -44, -10, -108, 18, 'rgba(255,206,168,ALPHA)', 'rgba(214,176,255,0.72)', 4.5);
    }

    // ④ 巨口：厚重装甲 + 张开的两片颚，内部白热喉咙
    function hullMaw() {
      drawGlow(glowWhite, 0, 58, 70, 0.3);
      hullThrust('rgba(255,240,214,0.4)', 3, 46, 46, 6);
      // 主体
      var g = ctx.createLinearGradient(-70, -40, 70, 60);
      g.addColorStop(0, '#3c3a34');
      g.addColorStop(0.4, '#d3cfc0');
      g.addColorStop(0.72, '#8e8878');
      g.addColorStop(1, '#23221e');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(0, 8, 76, 52, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,246,222,0.6)';
      ctx.lineWidth = 3;
      ctx.stroke();
      // 装甲分块
      ctx.strokeStyle = 'rgba(40,38,32,0.55)';
      ctx.lineWidth = 2.5;
      for (var bl = 0; bl < 3; bl++) {
        ctx.beginPath();
        ctx.moveTo(-70 + bl * 4, 10 + bl * 12);
        ctx.quadraticCurveTo(0, 26 + bl * 14, 70 - bl * 4, 10 + bl * 12);
        ctx.stroke();
      }
      // 喉咙白热
      var throat = ctx.createRadialGradient(0, -6, 2, 0, -6, 40);
      throat.addColorStop(0, 'rgba(255,255,246,0.95)');
      throat.addColorStop(0.5, 'rgba(255,214,150,0.7)');
      throat.addColorStop(1, 'rgba(120,60,20,0.0)');
      ctx.fillStyle = throat;
      ctx.beginPath();
      ctx.ellipse(0, -6, 34, 24, 0, 0, TAU);
      ctx.fill();
      // 上下两片颚（向外张开）
      ctx.strokeStyle = 'rgba(255,250,232,0.8)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(-52, -10);
      ctx.quadraticCurveTo(0, -62, 52, -10);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-52, 24);
      ctx.quadraticCurveTo(0, 66, 52, 24);
      ctx.stroke();
      // 牙
      for (var tt = 0; tt < 7; tt++) {
        var tx = -46 + tt * 15.5;
        var ty = -34 + Math.abs(tt - 3) * 3.2;
        ctx.fillStyle = 'rgba(255,252,240,0.9)';
        ctx.beginPath();
        ctx.moveTo(tx - 5, ty + 8);
        ctx.lineTo(tx + 5, ty + 8);
        ctx.lineTo(tx, ty - 6);
        ctx.closePath();
        ctx.fill();
      }
      drawGlow(glowWhite, 0, -4, 46, 0.4);
      hullLure(0, -54, 0, -106, 14, 'rgba(255,226,190,ALPHA)', 'rgba(255,240,214,0.7)', 4.5);
    }

    // ⑤ 深渊：三层旋转环甲 + 六边核心 + 双前刃 + 三根诱饵秆 + 环绕光点
    function hullAbyss() {
      drawGlow(glowPurple, 0, 58, 82, 0.34);
      hullThrust('rgba(140,186,255,0.46)', 3, 66, 46, 5);
      // 外层刻度环（缓慢正转）
      ctx.save();
      ctx.rotate(time * 0.55);
      ctx.strokeStyle = 'rgba(140,124,255,0.42)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(0, 0, 74, 56, 0, 0, TAU);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(180,240,255,0.5)';
      ctx.lineWidth = 2.5;
      for (var tk = 0; tk < 8; tk++) {
        var ta = tk * TAU / 8;
        var tx1 = Math.cos(ta) * 66, ty1 = Math.sin(ta) * 50;
        var tx2 = Math.cos(ta) * 74, ty2 = Math.sin(ta) * 56;
        ctx.beginPath();
        ctx.moveTo(tx1, ty1);
        ctx.lineTo(tx2, ty2);
        ctx.stroke();
      }
      ctx.restore();
      // 中层环（反转，慢）
      ctx.save();
      ctx.rotate(-time * 0.9);
      ctx.strokeStyle = 'rgba(210,180,255,0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(0, 2, 60, 45, 0, 0, TAU);
      ctx.stroke();
      ctx.restore();
      // 六边核心
      var g6 = ctx.createLinearGradient(-50, -46, 50, 46);
      g6.addColorStop(0, '#2a2440');
      g6.addColorStop(0.44, '#c9c2ec');
      g6.addColorStop(0.7, '#6b5ea0');
      g6.addColorStop(1, '#1a1730');
      ctx.fillStyle = g6;
      ctx.beginPath();
      for (var hv = 0; hv < 6; hv++) {
        var ha = -Math.PI / 2 + hv * TAU / 6;
        var hx = Math.cos(ha) * 54, hy = Math.sin(ha) * 42;
        if (hv === 0) ctx.moveTo(hx, hy); else ctx.lineTo(hx, hy);
      }
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(178,150,255,0.75)';
      ctx.lineWidth = 3;
      ctx.stroke();
      // 核心涡旋
      var core = ctx.createRadialGradient(0, 0, 2, 0, 0, 34);
      core.addColorStop(0, 'rgba(255,255,255,0.98)');
      core.addColorStop(0.4, 'rgba(168,140,255,0.9)');
      core.addColorStop(1, 'rgba(60,40,110,0.15)');
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(0, 0, 26 + Math.sin(time * 4) * 2, 0, TAU);
      ctx.fill();
      // 向前伸的两道切割刃
      for (var bl2 = 0; bl2 < 2; bl2++) {
        var bd = bl2 ? 1 : -1;
        ctx.strokeStyle = 'rgba(190,244,255,0.62)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(bd * 20, -30);
        ctx.quadraticCurveTo(bd * 34, -66, bd * 22, -96);
        ctx.stroke();
        drawGlow(glowPurple, bd * 22, -96, 18, 0.5);
      }
      // 环绕光点：三颗绕着机体转，越强越有排面
      for (var ob = 0; ob < 3; ob++) {
        var oa = time * 1.7 + ob * TAU / 3;
        var ox = Math.cos(oa) * 86, oy = Math.sin(oa) * 22 + 6;
        drawGlow(glowPurple, ox, oy, 16, 0.55);
        ctx.fillStyle = 'rgba(226,214,255,0.9)';
        ctx.beginPath();
        ctx.arc(ox, oy, 3.4, 0, TAU);
        ctx.fill();
      }
      // 主灯 + 两根副秆
      hullLure(0, -44, 0, -112, 15, 'rgba(212,190,255,ALPHA)', 'rgba(190,168,255,0.7)', 3.6);
      ctx.strokeStyle = 'rgba(170,220,255,0.55)';
      ctx.lineWidth = 2.4;
      for (var sdg = 0; sdg < 2; sdg++) {
        var sg = sdg ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(sg * 34, -22);
        ctx.quadraticCurveTo(sg * 52, -52, sg * 40, -76);
        ctx.stroke();
        drawGlow(glowCyan, sg * 40, -76, 12, 0.45);
      }
    }

    function renderPlayer() {
      var p = player;
      var blink = p.invuln > 0 && Math.floor(time * 14) % 2 === 0;
      ctx.save();
      ctx.translate(p.x, p.y);
      if (blink) ctx.globalAlpha = 0.45;

      // 机体照明：船体周围一圈柔光，把视线钉在自己身上（顺手也给海里做出「探照」的层次）
      ctx.globalCompositeOperation = 'lighter';
      var spg = ctx.createRadialGradient(0, 0, 10, 0, 0, 210);
      spg.addColorStop(0, 'rgba(140,235,235,0.11)');
      spg.addColorStop(0.5, 'rgba(120,220,225,0.05)');
      spg.addColorStop(1, 'rgba(120,220,225,0)');
      ctx.fillStyle = spg;
      ctx.beginPath();
      ctx.arc(0, 0, 210, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = 'source-over';

      /* 舰体朝向：立绘船头本来是朝上（-PI/2），所以补一个 +PI/2 再叠上转向角；
         bank 是转弯时的额外侧倾。尾流、呼吸光、过载环都在这个坐标系里，会一起转。 */
      ctx.rotate(p.faceA + Math.PI / 2 + p.bank * 0.45);

      // 航迹：船尾拖出的水纹环。船是「在水里往前冲」而不是挂在那儿
      for (var wi = 3; wi >= 0; wi--) {
        var wtW = time * 2.2 - wi * 0.55;
        var wrW = 26 + wi * 15 + Math.sin(wtW) * 4;
        ctx.globalAlpha = blink ? 0.10 : (0.15 - wi * 0.028);
        ctx.fillStyle = 'rgba(150,235,235,1)';
        ctx.beginPath();
        ctx.ellipse(Math.sin(wtW * 0.9) * 12, 58 + wi * 27, wrW, wrW * 0.34, 0, 0, TAU);
        ctx.fill();
      }
      // 两道长尾流：短气泡圈只说明「有阻力」，拉到 300 像素的尾流才说明「一直往前」
      for (var wl = 0; wl < 2; wl++) {
        var side = wl ? 1 : -1;
        for (var wsg = 0; wsg < 4; wsg++) {
          var segA = 0.13 * (1 - wsg * 0.22);
          var y0 = 66 + wsg * 62;
          var y1 = y0 + 70;
          var x0 = side * (16 + wsg * 9);
          var x1 = side * (22 + (wsg + 1) * 13);
          ctx.globalAlpha = blink ? segA * 0.5 : segA;
          ctx.strokeStyle = 'rgba(170,245,245,1)';
          ctx.lineWidth = 3.4 - wsg * 0.6;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.quadraticCurveTo((x0 + x1) * 0.5, (y0 + y1) * 0.5,
            x1 + Math.sin(time * 2.4 + wsg + wl) * 5, y1);
          ctx.stroke();
        }
      }
      // 尾流气泡：被船甩在身后、往下飘散。没有这一层，尾迹只是几个光圈
      for (var wb = 0; wb < 7; wb++) {
        var wbt = (time * 1.8 + wb * 0.52) % 1;
        var wbx = Math.sin(wb * 2.1 + time * 1.3) * (18 + 14 * wbt);
        var wby = 42 + wbt * 230;
        ctx.globalAlpha = (1 - wbt) * 0.26;
        ctx.fillStyle = 'rgba(180,245,245,1)';
        ctx.beginPath();
        ctx.arc(wbx, wby, 2.4 + wb * 0.6, 0, TAU);
        ctx.fill();
      }
      if (blink) ctx.globalAlpha = 0.45; else ctx.globalAlpha = 1;

      // 轻微侧倾 + 上下浮动：静止时也不像一张贴上去的图
      ctx.rotate(Math.sin(time * 1.15) * 0.026);
      ctx.translate(0, Math.sin(time * 1.9) * 3);
      hullForGun(shipGun);
      // 机体呼吸光：机身外一圈缓慢起伏的泛光，静止时也不「死」
      var breath = 0.5 + 0.5 * Math.sin(time * 2.2);
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(150,255,240,' + (0.06 + breath * 0.10).toFixed(2) + ')';
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.ellipse(0, 6, 78 + breath * 5, 58 + breath * 4, 0, 0, TAU);
      ctx.stroke();
      ctx.globalCompositeOperation = 'source-over';
      // 过载中的统一提示：一圈往外扩的脉冲环，五艘船都吃这一层
      if (p.overloadT > 0) {
        var pr = 78 + Math.sin(time * 12) * 6;
        ctx.strokeStyle = 'rgba(255,220,150,0.45)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(0, 0, pr, pr * 0.72, 0, 0, TAU);
        ctx.stroke();
      }

      ctx.restore();
    }

    /* ---------------- 敌人 ---------------- */
    function renderEnemy(e) {
      ctx.save();
      ctx.translate(e.x, e.y);

      if (drawEnemyArt(e)) {
        // 位图版怪物已经画完，下面的代码怪物只作兜底
      } else if (e.kind === 'jelly') {
        var rr = e.r;
        // 伞盖
        var g = ctx.createRadialGradient(0, -rr * 0.2, 2, 0, 0, rr * 1.1);
        g.addColorStop(0, 'rgba(150,255,225,0.95)');
        g.addColorStop(0.55, 'rgba(70,215,190,0.7)');
        g.addColorStop(1, 'rgba(15,90,90,0.85)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.ellipse(0, 0, rr, rr * 0.82, 0, Math.PI, TAU);
        ctx.fill();
        // 内部放射血管
        ctx.strokeStyle = 'rgba(255,190,120,0.55)';
        ctx.lineWidth = 2;
        for (var v = 0; v < 5; v++) {
          var a = Math.PI + (v + 0.5) * Math.PI / 5;
          ctx.beginPath();
          ctx.moveTo(0, -rr * 0.15);
          ctx.lineTo(Math.cos(a) * rr * 0.8, Math.sin(a) * rr * 0.6 - rr * 0.05);
          ctx.stroke();
        }
        // 边缘光点
        for (var d = 0; d < 7; d++) {
          var da = Math.PI + d * Math.PI / 6;
          var dx = Math.cos(da) * rr * 0.95, dy = Math.sin(da) * rr * 0.75;
          drawGlow(glowOrange, dx, dy, 9, 0.7);
        }
        // 触须
        ctx.strokeStyle = 'rgba(120,240,215,0.55)';
        ctx.lineWidth = 3;
        for (var t = 0; t < 5; t++) {
          var off = (t - 2) * rr * 0.32;
          var ph = Math.sin(time * 2.2 + e.seed + t) * 0.5;
          ctx.beginPath();
          ctx.moveTo(off, 4);
          ctx.quadraticCurveTo(off + ph * 18, rr * 0.85, off + ph * 30, rr * 1.5);
          ctx.stroke();
        }
        drawGlow(glowCyan, 0, -rr * 0.2, rr * 1.7, 0.28);

      } else if (e.kind === 'shrimp') {
        var sr = e.r;
        var ang = Math.atan2(e.vy, e.vx) - Math.PI / 2;
        ctx.rotate(ang);
        // 分节甲壳
        var sg = ctx.createLinearGradient(0, -sr, 0, sr);
        sg.addColorStop(0, '#4d6b72');
        sg.addColorStop(0.5, '#14403f');
        sg.addColorStop(1, '#071c20');
        ctx.fillStyle = sg;
        ctx.beginPath();
        ctx.ellipse(0, 0, sr * 0.55, sr, 0, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(140,255,235,0.45)';
        ctx.lineWidth = 2;
        ctx.stroke();
        // 背部光点
        for (var s = 0; s < 4; s++) {
          drawGlow(glowOrange, 0, -sr * 0.6 + s * sr * 0.42, 11, 0.85);
        }
        // 触须
        ctx.strokeStyle = 'rgba(200,255,245,0.5)';
        ctx.lineWidth = 2;
        for (var q = 0; q < 2; q++) {
          ctx.beginPath();
          ctx.moveTo((q ? 1 : -1) * sr * 0.3, -sr * 0.9);
          ctx.quadraticCurveTo((q ? 1 : -1) * sr * 1.1, -sr * 1.4, (q ? 1 : -1) * sr * 0.8, -sr * 1.9);
          ctx.stroke();
        }
        ctx.rotate(-ang);

      } else if (e.kind === 'tube') {
        var tr = e.r;
        // 管身
        var tg = ctx.createLinearGradient(-tr, 0, tr, 0);
        tg.addColorStop(0, '#06181a');
        tg.addColorStop(0.5, '#2f4d4a');
        tg.addColorStop(1, '#0a2225');
        ctx.fillStyle = tg;
        ctx.beginPath();
        ctx.moveTo(-tr * 0.45, tr * 1.6);
        ctx.quadraticCurveTo(-tr * 0.7, 0, -tr * 0.3, -tr * 0.9);
        ctx.lineTo(tr * 0.3, -tr * 0.9);
        ctx.quadraticCurveTo(tr * 0.7, 0, tr * 0.45, tr * 1.6);
        ctx.closePath();
        ctx.fill();
        // 管口扇形
        ctx.fillStyle = 'rgba(255,170,90,0.85)';
        ctx.beginPath();
        ctx.ellipse(0, -tr * 0.85, tr * 0.42, tr * 0.18, 0, 0, TAU);
        ctx.fill();
        drawGlow(glowOrange, 0, -tr * 0.85, tr * 1.5, 0.55 + 0.25 * Math.sin(time * 3 + e.seed));
        // 管身发光节
        for (var tp = 0; tp < 4; tp++) {
          drawGlow(glowCyan, 0, tp * tr * 0.4, 13, 0.5);
        }

      } else if (e.kind === 'ray') {
        /* 幽光鳐：两片大翼 + 一条摆动的长尾 + 翼尖灯。
           半透明、微微发光，在深水里像一块游动的光斑 */
        var rf = Math.sin(e.t * 6 + e.seed);          // 扇翅
        var rb = Math.sin(e.t * 1.7 + e.seed);        // 整个人上下飘
        ctx.rotate(e.dir * 0.18 + e.t * 0.9 + rb * 0.06);
        // 翼
        ctx.globalCompositeOperation = 'lighter';
        var wingG = ctx.createLinearGradient(0, -20, 0, 30);
        wingG.addColorStop(0, 'rgba(160,255,242,0.62)');
        wingG.addColorStop(1, 'rgba(34,160,170,0.18)');
        ctx.fillStyle = wingG;
        ctx.beginPath();
        ctx.moveTo(0, -8);
        ctx.quadraticCurveTo(-52 - rf * 10, 6, -34, 26 + rf * 7);
        ctx.quadraticCurveTo(-12, 22, 0, 10);
        ctx.quadraticCurveTo(12, 22, 34, 26 + rf * 7);
        ctx.quadraticCurveTo(52 + rf * 10, 6, 0, -8);
        ctx.closePath();
        ctx.fill();
        // 翼缘描一道亮边，不然深底上整条鳐会糊进背景
        ctx.strokeStyle = 'rgba(200,255,250,0.55)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.globalCompositeOperation = 'source-over';
        // 翼骨
        ctx.strokeStyle = 'rgba(170,255,245,0.6)';
        ctx.lineWidth = 2;
        for (var wb = -1; wb <= 1; wb += 2) {
          ctx.beginPath();
          ctx.moveTo(wb * 6, -6);
          ctx.quadraticCurveTo(wb * 30, 2, wb * 40, 20 + rf * 5);
          ctx.stroke();
        }
        // 身体
        var rayBody = ctx.createRadialGradient(-3, -4, 2, 0, 0, 20);
        rayBody.addColorStop(0, 'rgba(235,255,250,0.95)');
        rayBody.addColorStop(0.6, 'rgba(60,200,205,0.75)');
        rayBody.addColorStop(1, 'rgba(6,60,70,0.55)');
        ctx.fillStyle = rayBody;
        ctx.beginPath();
        ctx.ellipse(0, 0, 15, 12, 0, 0, TAU);
        ctx.fill();
        // 长尾
        ctx.strokeStyle = 'rgba(140,250,235,0.55)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(0, 10);
        ctx.quadraticCurveTo(rf * 12, 40, rf * 26, 72);
        ctx.stroke();
        // 翼尖灯
        drawGlow(glowCyan, -40, 20 + rf * 5, 18, 0.7);
        drawGlow(glowCyan, 40, 20 + rf * 5, 18, 0.7);

      } else if (e.kind === 'crab') {
        /* 灯笼蟹：宽扁硬壳 + 两只大钳（会开合）+ 六条腿 + 两只橙眼灯。
           横着爬过来，全靠「壳大、钳子开合」的动感撑住存在感 */
        var cpin = Math.abs(Math.sin(e.t * 2.2 + e.seed));
        // 腿
        ctx.strokeStyle = 'rgba(120,205,195,0.5)';
        ctx.lineWidth = 3;
        for (var cg = 0; cg < 3; cg++) {
          var cxo = -18 + cg * 18;
          var csw = Math.sin(e.t * 6 + cg * 1.2) * 6;
          ctx.beginPath();
          ctx.moveTo(cxo, 8);
          ctx.quadraticCurveTo(cxo - 14, 24 + csw, cxo - 24, 34 + csw);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(cxo, 8);
          ctx.quadraticCurveTo(cxo + 14, 24 - csw, cxo + 24, 34 - csw);
          ctx.stroke();
        }
        // 壳：宽椭圆，中间一道脊
        var cshell = ctx.createLinearGradient(0, -30, 0, 26);
        cshell.addColorStop(0, '#a6c2b9');
        cshell.addColorStop(0.45, '#3f6763');
        cshell.addColorStop(1, '#0f2a2c');
        ctx.fillStyle = cshell;
        ctx.beginPath();
        ctx.ellipse(0, 0, 42, 29, 0, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(150,255,235,0.45)';
        ctx.lineWidth = 2;
        ctx.stroke();
        // 壳纹：几道横向弧线
        ctx.strokeStyle = 'rgba(190,255,245,0.22)';
        ctx.lineWidth = 2;
        for (var cr = 0; cr < 3; cr++) {
          ctx.beginPath();
          ctx.ellipse(0, -10 + cr * 10, 32 - cr * 6, 12, 0, Math.PI, TAU);
          ctx.stroke();
        }
        // 两只钳子
        for (var cp2 = -1; cp2 <= 1; cp2 += 2) {
          ctx.save();
          ctx.translate(cp2 * 44, -2);
          ctx.rotate(cp2 * (0.2 + cpin * 0.34));
          ctx.fillStyle = 'rgba(96,140,134,0.95)';
          ctx.beginPath();
          ctx.ellipse(cp2 * 10, 0, 17, 10, 0, 0, TAU);
          ctx.fill();
          ctx.strokeStyle = 'rgba(170,255,235,0.5)';
          ctx.lineWidth = 2;
          ctx.stroke();
          // 钳口
          ctx.strokeStyle = 'rgba(30,60,60,0.9)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(cp2 * 20, -6);
          ctx.lineTo(cp2 * 26, 4);
          ctx.stroke();
          ctx.restore();
        }
        // 两只眼灯
        drawGlow(glowOrange, -15, -20, 20, 0.85);
        drawGlow(glowOrange, 15, -20, 20, 0.85);
        ctx.fillStyle = 'rgba(255,225,180,0.95)';
        ctx.beginPath();
        ctx.arc(-15, -20, 4.5, 0, TAU);
        ctx.arc(15, -20, 4.5, 0, TAU);
        ctx.fill();

      } else if (e.kind === 'urchin') {
        /* 棘球：一颗会转的刺球，中心是暗红的核。
           刺的长度跟着呼吸伸缩，一看就知道「这货很硬」 */
        ctx.rotate(e.spin);
        var ur = e.r;
        ctx.strokeStyle = 'rgba(200,235,245,0.6)';
        ctx.lineWidth = 2.5;
        for (var us = 0; us < 13; us++) {
          var ua = us * TAU / 13;
          var ul = ur * (1.42 + 0.16 * Math.sin(e.t * 3 + us * 1.7));
          ctx.beginPath();
          ctx.moveTo(Math.cos(ua) * ur * 0.66, Math.sin(ua) * ur * 0.66);
          ctx.lineTo(Math.cos(ua) * ul, Math.sin(ua) * ul);
          ctx.stroke();
          // 刺尖一点冷光
          if (us % 3 === 0) drawGlow(glowWhite, Math.cos(ua) * ul, Math.sin(ua) * ul, 10, 0.45);
        }
        // 核
        var ucore = ctx.createRadialGradient(-5, -7, 3, 0, 0, ur);
        ucore.addColorStop(0, 'rgba(255,225,195,0.95)');
        ucore.addColorStop(0.45, 'rgba(186,86,120,0.88)');
        ucore.addColorStop(1, 'rgba(34,8,22,0.92)');
        ctx.fillStyle = ucore;
        ctx.beginPath();
        ctx.arc(0, 0, ur * 0.84, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,160,190,0.4)';
        ctx.lineWidth = 2;
        ctx.stroke();
        drawGlow(glowOrange, 0, 0, ur * 2.2, 0.34);

      } else if (e.kind === 'eel') {
        /* 电鳗：一条带电弧的细长身体，头朝速度方向。
         * 蓄力那 0.65 秒整条会亮起来并炸出电弧——这是给玩家的唯一预告 */
        var er2 = e.r;
        var chg = e.charge > 0 ? clamp(1 - e.charge / 0.65, 0, 1) : 0;
        var eAng = Math.atan2(e.vy, e.vx);
        ctx.save();
        ctx.rotate(eAng);
        ctx.globalCompositeOperation = 'lighter';
        var eGrad = ctx.createLinearGradient(-er2 * 3.4, 0, er2 * 1.4, 0);
        eGrad.addColorStop(0, 'rgba(60,160,255,0)');
        eGrad.addColorStop(0.55, 'rgba(110,225,255,' + (0.20 + chg * 0.42) + ')');
        eGrad.addColorStop(1, 'rgba(170,255,250,' + (0.34 + chg * 0.46) + ')');
        ctx.fillStyle = eGrad;
        ctx.beginPath();
        ctx.moveTo(-er2 * 3.6, 0);
        ctx.quadraticCurveTo(-er2 * 1.5, -er2 * 0.62, er2 * 1.0, -er2 * 0.30);
        ctx.lineTo(er2 * 1.7, 0);
        ctx.lineTo(er2 * 1.0, er2 * 0.30);
        ctx.quadraticCurveTo(-er2 * 1.5, er2 * 0.62, -er2 * 3.6, 0);
        ctx.fill();
        ctx.restore();

        // 本体：深色骨节 + 亮边
        ctx.save();
        ctx.rotate(eAng);
        ctx.fillStyle = 'rgba(12,32,48,0.92)';
        ctx.beginPath();
        ctx.ellipse(0, 0, er2 * 1.62, er2 * 0.44, 0, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(150,245,255,' + (0.45 + chg * 0.5) + ')';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();

        // 头
        var eHead = ctx.createRadialGradient(-er2 * 0.1, -er2 * 0.12, 2, 0, 0, er2 * 0.92);
        eHead.addColorStop(0, 'rgba(235,255,255,0.98)');
        eHead.addColorStop(0.5, 'rgba(110,225,255,0.92)');
        eHead.addColorStop(1, 'rgba(16,58,92,0.95)');
        ctx.fillStyle = eHead;
        ctx.beginPath();
        ctx.arc(0, 0, er2 * 0.8, 0, TAU);
        ctx.fill();
        // 眼
        ctx.fillStyle = 'rgba(255,240,180,0.95)';
        ctx.beginPath();
        ctx.arc(er2 * 0.30, -er2 * 0.24, er2 * 0.14, 0, TAU);
        ctx.fill();

        // 电弧：蓄力越长劈得越凶
        if (chg > 0.05) {
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.strokeStyle = 'rgba(180,250,255,' + (0.30 + chg * 0.55) + ')';
          ctx.lineWidth = 2;
          for (var ar = 0; ar < 3; ar++) {
            var aBase = e.seed + ar * 2.1 + time * 9;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            var rr3 = er2 * (0.9 + chg * 0.7);
            for (var st = 1; st <= 4; st++) {
              var aa = aBase + Math.sin(aBase * 3 + st) * 0.5;
              rr3 = er2 * (0.6 + chg * 0.55) * st * 0.62;
              ctx.lineTo(Math.cos(aa) * rr3, Math.sin(aa) * rr3);
            }
            ctx.stroke();
          }
          ctx.restore();
          drawGlow(glowCyan, 0, 0, er2 * (1.7 + chg * 1.0), 0.22 + chg * 0.34);
        }

      } else if (e.kind === 'serpent') {
        /* 海蛇：身节由尾到头串起来画，头上有冠、身节内侧有骨光 */
        var segsA = e.segs || [];
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        for (var si2 = segsA.length - 1; si2 >= 0; si2--) {
          var so = segsA[si2];
          var k = 1 - si2 / (segsA.length + 2);
          var sr = e.r * (0.36 + k * 0.42);
          drawGlow(glowCyan, so.x - e.x, so.y - e.y, sr * 1.8, 0.14 + k * 0.10);
        }
        ctx.restore();
        for (var si3 = segsA.length - 1; si3 >= 0; si3--) {
          var so2 = segsA[si3];
          var k2 = 1 - si3 / (segsA.length + 2);
          var sr2 = e.r * (0.36 + k2 * 0.42);
          var sgr = ctx.createRadialGradient(
            so2.x - e.x - sr2 * 0.3, so2.y - e.y - sr2 * 0.3, 1,
            so2.x - e.x, so2.y - e.y, sr2);
          sgr.addColorStop(0, 'rgba(190,255,240,0.85)');
          sgr.addColorStop(0.55, 'rgba(52,150,150,0.85)');
          sgr.addColorStop(1, 'rgba(8,34,44,0.9)');
          ctx.fillStyle = sgr;
          ctx.beginPath();
          ctx.arc(so2.x - e.x, so2.y - e.y, sr2, 0, TAU);
          ctx.fill();
          // 背脊光点
          if (si3 % 2 === 0) drawGlow(glowOrange, so2.x - e.x, so2.y - e.y, sr2 * 1.5, 0.20);
        }
        // 头
        var hgr = ctx.createRadialGradient(-e.r * 0.2, -e.r * 0.25, 3, 0, 0, e.r);
        hgr.addColorStop(0, 'rgba(235,255,245,0.96)');
        hgr.addColorStop(0.5, 'rgba(70,190,180,0.92)');
        hgr.addColorStop(1, 'rgba(10,44,52,0.95)');
        ctx.fillStyle = hgr;
        ctx.beginPath();
        ctx.ellipse(0, 0, e.r * 0.92, e.r * 0.74, 0, 0, TAU);
        ctx.fill();
        // 冠
        ctx.strokeStyle = 'rgba(255,190,120,0.75)';
        ctx.lineWidth = 2.5;
        for (var cr = 0; cr < 3; cr++) {
          var ca = -Math.PI / 2 + (cr - 1) * 0.42;
          ctx.beginPath();
          ctx.moveTo(Math.cos(ca) * e.r * 0.6, Math.sin(ca) * e.r * 0.6);
          ctx.lineTo(Math.cos(ca) * e.r * 1.16, Math.sin(ca) * e.r * 1.16);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(255,225,150,0.95)';
        ctx.beginPath();
        ctx.arc(e.dir * e.r * 0.30, -e.r * 0.16, e.r * 0.13, 0, TAU);
        ctx.fill();

      } else if (e.kind === 'clam') {
        /* 巨蚌：两片壳按 en.open 开合，张开时露出里面那颗会发光的珍珠 */
        var clr = e.r;
        var op = e.open == null ? 0.5 : e.open;
        var spread = 0.16 + op * 0.72;
        // 壳后光
        drawGlow(glowOrange, 0, 0, clr * 2.1, 0.16 + op * 0.20);
        // 珍珠
        var pgr = ctx.createRadialGradient(-clr * 0.15, -clr * 0.15, 2, 0, 0, clr * 0.62);
        pgr.addColorStop(0, 'rgba(255,255,245,0.98)');
        pgr.addColorStop(0.55, 'rgba(255,225,190,0.85)');
        pgr.addColorStop(1, 'rgba(120,70,40,0.0)');
        ctx.fillStyle = pgr;
        ctx.beginPath();
        ctx.arc(0, 0, clr * 0.62 * (0.55 + op * 0.45), 0, TAU);
        ctx.fill();
        // 上下两片壳
        for (var sh = 0; sh < 2; sh++) {
          var sgn = sh === 0 ? -1 : 1;
          ctx.save();
          ctx.rotate(sgn * spread * 0.5);
          var sgg = ctx.createLinearGradient(0, 0, 0, sgn * clr * 1.1);
          sgg.addColorStop(0, 'rgba(255,240,215,0.42)');
          sgg.addColorStop(0.5, 'rgba(150,110,80,0.9)');
          sgg.addColorStop(1, 'rgba(30,20,18,0.96)');
          ctx.fillStyle = sgg;
          ctx.beginPath();
          ctx.ellipse(0, sgn * clr * 0.30, clr, clr * 0.78, 0, sgn > 0 ? 0 : Math.PI, sgn > 0 ? Math.PI : TAU);
          ctx.fill();
          // 壳纹
          ctx.strokeStyle = 'rgba(255,215,170,0.30)';
          ctx.lineWidth = 1.6;
          for (var gr2 = 1; gr2 <= 3; gr2++) {
            ctx.beginPath();
            ctx.ellipse(0, sgn * clr * 0.30, clr * (0.30 + gr2 * 0.22), clr * (0.22 + gr2 * 0.17),
              0, sgn > 0 ? 0 : Math.PI, sgn > 0 ? Math.PI : TAU);
            ctx.stroke();
          }
          ctx.restore();
        }

      } else if (e.kind === 'boss') {
        renderBoss(e);
      }

      // 受击闪白
      if (e.flash > 0) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = clamp(e.flash, 0, 1) * 0.75;
        ctx.drawImage(glowWhite, -e.r * 1.5, -e.r * 1.5, e.r * 3, e.r * 3);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
      }
      // 灼烧：整只怪被火包住 + 往上蹿的火舌，比原来只有一层橙光明显得多
      if (e.burnT > 0) {
        var bk = Math.min(1, e.burnT / 1.2);
        ctx.globalAlpha = 0.20 * bk + 0.06;
        ctx.fillStyle = 'rgba(255,120,40,1)';
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.02, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.42 * bk;
        ctx.drawImage(glowEmber, -e.r * 1.35, -e.r * 1.4, e.r * 2.7, e.r * 2.7);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = 'rgba(255,170,80,' + (0.40 + 0.22 * Math.sin(time * 10 + e.seed)).toFixed(2) + ')';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.14, 0, TAU);
        ctx.stroke();
        // 火舌：3 束往上蹿的橙色水滴，一眼能认出「它在烧」
        for (var ft = 0; ft < 3; ft++) {
          var fp = (time * 1.5 + ft * 0.33 + (e.seed || 0) * 0.2) % 1;
          var fx2 = (ft - 1) * e.r * 0.55 + Math.sin(time * 4 + ft * 2) * e.r * 0.18;
          var fy2 = -e.r * 0.5 - fp * e.r * 1.9;
          var fs2 = (1 - fp) * e.r * 0.42 + 3;
          ctx.fillStyle = 'rgba(255,' + Math.round(190 - fp * 80) + ',90,' + (0.75 * (1 - fp)).toFixed(2) + ')';
          ctx.beginPath();
          ctx.ellipse(fx2, fy2, fs2 * 0.55, fs2, 0, 0, TAU);
          ctx.fill();
        }
      }
      // 低温：被减速的怪整只泛冷蓝 + 外圈霜雾 + 身边飘六角冰晶
      // 之前减速只有数值，玩家完全看不出「打中之后它慢下来了」，这是最该补的一处
      if (e.slowT > 0 && !e.isBoss) {
        var sk = Math.min(1, e.slowT / 1.5);
        ctx.globalAlpha = 0.14 + 0.05 * (lv.frost || 1);
        ctx.fillStyle = 'rgba(110,190,255,1)';
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.02, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.32 * sk;
        ctx.drawImage(glowFrost, -e.r * 1.4, -e.r * 1.4, e.r * 2.8, e.r * 2.8);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = 'rgba(190,235,255,' + (0.45 + 0.15 * Math.sin(time * 5 + e.seed)).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.18, 0, TAU);
        ctx.stroke();
        for (var fc = 0; fc < 3; fc++) {
          var cp = (time * 0.6 + fc * 0.34) % 1;
          var cxp = Math.sin(time * 1.5 + fc * 2.2 + (e.seed || 0)) * e.r * 0.9;
          var cyp = -e.r * 1.25 + cp * e.r * 2.4;
          ctx.fillStyle = 'rgba(215,245,255,' + (0.75 * (1 - Math.abs(cp - 0.5) * 2)).toFixed(2) + ')';
          ctx.beginPath();
          for (var cv = 0; cv < 6; cv++) {
            var cva = cv * TAU / 6 + time * 0.8;
            var cvx = cxp + Math.cos(cva) * 3.2, cvy = cyp + Math.sin(cva) * 3.2;
            if (cv === 0) ctx.moveTo(cvx, cvy); else ctx.lineTo(cvx, cvy);
          }
          ctx.closePath();
          ctx.fill();
        }
      }
      if (e.poisonT > 0 && e.poisonStacks > 0) {
        var nps = Math.min(5, e.poisonStacks);
        // 先把整只怪染一层绿：光靠叠加式发光，在水母这种自带青光的敌人身上会被吃掉
        ctx.globalAlpha = 0.16 + 0.07 * nps;
        ctx.fillStyle = 'rgba(150,225,70,1)';
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.02, 0, TAU);
        ctx.fill();
        ctx.globalAlpha = 1;
        // 再叠发光：外圈看起来像一层毒雾裹着
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.34 + 0.12 * nps;
        ctx.drawImage(glowToxic, -e.r * 1.35, -e.r * 1.35, e.r * 2.7, e.r * 2.7);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        // 绿色描边：层数越多越亮，扫一眼就知道哪只被毒透了
        ctx.strokeStyle = 'rgba(200,255,120,' + (0.45 + 0.10 * nps).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, e.r * 1.16, 0, TAU);
        ctx.stroke();
        // 身上冒毒泡：层数越多泡越多，一眼能看出「这只被腌入味儿了」
        for (var np = 0; np < nps; np++) {
          var ppt = (time * 0.85 + np * 0.37 + (e.seed || 0) * 0.13) % 1;
          ctx.fillStyle = 'rgba(190,255,140,' + (0.60 * (1 - ppt)).toFixed(2) + ')';
          ctx.beginPath();
          ctx.arc(Math.sin(time * 2.6 + np * 2.1 + (e.seed || 0)) * e.r * 0.85,
            -e.r * 0.55 - ppt * e.r * 2.1,
            2.4 + ppt * 4.6, 0, TAU);
          ctx.fill();
        }
      }
      ctx.restore();

      // 血条只给管虫这种「有血量的目标」和 Boss；水母/盲虾数量太多，
      // 每条都画一条黑杠会在画面上糊成一片
      if (!e.isBoss && e.kind === 'tube' && e.hp < e.maxHp) {
        var bw = e.r * 1.5;
        ctx.fillStyle = 'rgba(4,26,30,0.5)';
        ctx.fillRect(e.x - bw / 2, e.y - e.r * 1.7, bw, 4);
        ctx.fillStyle = 'rgba(120,255,225,0.9)';
        ctx.fillRect(e.x - bw / 2, e.y - e.r * 1.7, bw * (e.hp / e.maxHp), 4);
      }
    }

    function renderBoss(b) {
      var bt = b.bossType || 0;
      if (bt === 1) { renderBossCrab(b); return; }
      if (bt === 2) { renderBossLantern(b); return; }
      if (bt === 3) { renderBossWreck(b); return; }
      if (bt === 4) { renderBossUrchin(b); return; }
      renderBossLeviathan(b);
    }

    // 共用：蓄力预警圈（越亮越粗 = 越接近发射）
    function bossChargeWarn(b, R) {
      if (!b.chargeT) return;
      var p = 1 - b.chargeT / 0.45;
      ctx.strokeStyle = 'rgba(255,150,80,' + (0.30 + 0.55 * p) + ')';
      ctx.lineWidth = 4 + 7 * p;
      ctx.beginPath();
      ctx.arc(0, 0, R * (1.32 - p * 0.4), 0, TAU);
      ctx.stroke();
    }

    function renderBossLeviathan(b) {
      var R = b.r;
      // 张嘴程度 / 诱饵灯颜色现在由「血量档位 + 是否在蓄力」驱动：
      // 蓄力的这 0.5 秒是玩家最好认的预警，所以做得越夸张越好
      var st = bossStage(b);
      var chg = b.chargeT > 0 ? 1 : 0;
      var mouthOpen = 0.34 + chg * 0.55 + st * 0.10 + Math.sin(time * 2) * 0.04;
      var skin = ctx.createRadialGradient(-R * 0.3, -R * 0.4, 10, 0, 0, R * 1.2);
      skin.addColorStop(0, '#3b5560');
      skin.addColorStop(0.5, '#16303a');
      skin.addColorStop(1, '#050f14');
      ctx.fillStyle = skin;
      // 头部：宽扁椭圆
      ctx.beginPath();
      ctx.ellipse(0, 0, R, R * 0.92, 0, 0, TAU);
      ctx.fill();

      // 蓄力预警：一圈从内向外收的橙环 + 全身描边发红
      if (chg) {
        var p = 1 - b.chargeT / 0.5;
        ctx.strokeStyle = 'rgba(255,140,70,' + (0.35 + 0.55 * p) + ')';
        ctx.lineWidth = 4 + 6 * p;
        ctx.beginPath();
        ctx.arc(0, 0, R * 1.5 * (1.25 - p * 0.5), 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,190,120,' + (0.25 + 0.5 * p) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(0, 0, R * 1.02, R * 0.94, 0, 0, TAU);
        ctx.stroke();
      }

      // 诱饵触须
      ctx.strokeStyle = 'rgba(160,220,215,0.8)';
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.moveTo(R * 0.1, -R * 0.75);
      ctx.quadraticCurveTo(R * 0.55, -R * 1.35, R * 0.15, -R * 1.55);
      ctx.stroke();
      var lv = chg ? 1 : (st >= 2 ? 0.9 : 0.6);
      drawGlow(chg || st >= 2 ? glowOrange : glowCyan, R * 0.15, -R * 1.55, 60, 0.6 + 0.4 * lv);
      ctx.fillStyle = 'rgba(255,205,150,' + (0.5 + 0.5 * lv) + ')';
      ctx.beginPath();
      ctx.arc(R * 0.15, -R * 1.55, 17, 0, TAU);
      ctx.fill();

      // 嘴
      var mo = R * 0.55 * mouthOpen;
      ctx.fillStyle = '#020708';
      ctx.beginPath();
      ctx.ellipse(0, R * 0.28, R * 0.68, mo, 0, 0, TAU);
      ctx.fill();
      // 口腔灼光
      drawGlow(glowOrange, 0, R * 0.28, R * 0.6, 0.45 + 0.3 * mouthOpen);

      // 牙
      ctx.fillStyle = 'rgba(230,240,235,0.92)';
      for (var i = 0; i < 7; i++) {
        var tx = -R * 0.58 + i * R * 0.19;
        ctx.beginPath();
        ctx.moveTo(tx, R * 0.28 - mo * 0.9);
        ctx.lineTo(tx + R * 0.07, R * 0.28 - mo * 0.9);
        ctx.lineTo(tx + R * 0.035, R * 0.12);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(tx, R * 0.28 + mo * 0.9);
        ctx.lineTo(tx + R * 0.07, R * 0.28 + mo * 0.9);
        ctx.lineTo(tx + R * 0.035, R * 0.44);
        ctx.closePath();
        ctx.fill();
      }

      // 鳞片鳍
      ctx.fillStyle = 'rgba(60,200,170,0.42)';
      for (var fq = 0; fq < 2; fq++) {
        var sx = fq ? 1 : -1;
        ctx.beginPath();
        ctx.moveTo(sx * R * 0.92, -R * 0.1);
        ctx.quadraticCurveTo(sx * R * 1.36, R * 0.1, sx * R * 1.02, R * 0.5);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(140,255,225,0.6)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      drawGlow(glowCyan, 0, 0, R * 2, 0.18);
    }

    /* 铁钳蟹王：横跨半个屏的宽体装甲蟹。
       两只巨钳会开合，钳口里是三门炮；中央一块装甲核心，蓄力时整块变红 */
    function renderBossCrab(b) {
      var R = b.r;
      var chg = b.chargeT > 0 ? 1 : 0;
      var open = 0.56 + 0.44 * Math.abs(Math.sin((b.clawPhase || 0)));
      bossChargeWarn(b, R);

      // 尾推蓝焰（三束，被压在壳下）
      ctx.globalCompositeOperation = 'lighter';
      for (var fl = -1; fl <= 1; fl++) {
        var fh = 46 + Math.sin(time * 14 + fl * 1.4) * 14;
        ctx.fillStyle = 'rgba(90,200,255,0.18)';
        ctx.beginPath();
        ctx.ellipse(fl * R * 0.52, R * 0.66, 24, fh, 0, 0, TAU);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';

      // 八条关节腿（画细、压暗：腿是配角，别抢壳和钳子的戏）
      ctx.strokeStyle = 'rgba(92,128,122,0.5)';
      ctx.lineWidth = 4.5;
      for (var lg = 0; lg < 4; lg++) {
        for (var sd = -1; sd <= 1; sd += 2) {
          var lx = sd * (R * 0.58 + lg * R * 0.15);
          var bend = Math.sin(time * 4 + lg * 1.2) * 9;
          ctx.beginPath();
          ctx.moveTo(lx, R * 0.04 + lg * R * 0.1);
          ctx.quadraticCurveTo(lx + sd * 26, R * 0.3 + bend, lx + sd * 52, R * 0.46 + bend);
          ctx.stroke();
        }
      }

      // 主壳
      var shg = ctx.createLinearGradient(-R, -R * 0.5, R, R * 0.7);
      shg.addColorStop(0, '#c2d8d0');
      shg.addColorStop(0.32, '#5d827b');
      shg.addColorStop(0.68, '#1e3d3e');
      shg.addColorStop(1, '#061618');
      ctx.fillStyle = shg;
      ctx.beginPath();
      ctx.ellipse(0, 0, R * 1.02, R * 0.6, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(190,255,242,0.5)';
      ctx.lineWidth = 3;
      ctx.stroke();

      // 壳上的甲片分隔线
      ctx.strokeStyle = 'rgba(20,44,44,0.7)';
      ctx.lineWidth = 3;
      for (var sv = -2; sv <= 2; sv++) {
        ctx.beginPath();
        ctx.moveTo(sv * R * 0.3, -R * 0.56);
        ctx.quadraticCurveTo(sv * R * 0.38, 0, sv * R * 0.34, R * 0.54);
        ctx.stroke();
      }
      // 铆钉点阵
      ctx.fillStyle = 'rgba(200,255,245,0.35)';
      for (var rv = 0; rv < 14; rv++) {
        var rax = -R * 0.86 + (rv % 7) * R * 0.28;
        var ray2 = (rv < 7 ? -R * 0.34 : R * 0.3);
        ctx.beginPath();
        ctx.arc(rax, ray2, 2.6, 0, TAU);
        ctx.fill();
      }

      // 中央装甲核心：六边形护罩里一颗小灯，蓄力时红亮
      ctx.fillStyle = 'rgba(16,40,40,0.85)';
      ctx.beginPath();
      for (var hx2 = 0; hx2 < 6; hx2++) {
        var ha2 = hx2 * TAU / 6 + Math.PI / 6;
        var hxx = Math.cos(ha2) * R * 0.27, hyy = Math.sin(ha2) * R * 0.33;
        if (hx2 === 0) ctx.moveTo(hxx, hyy); else ctx.lineTo(hxx, hyy);
      }
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = chg ? 'rgba(255,190,130,0.9)' : 'rgba(150,255,240,0.5)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      var coreG = ctx.createRadialGradient(-R * 0.04, -R * 0.06, 3, 0, 0, R * 0.22);
      coreG.addColorStop(0, chg ? 'rgba(255,250,230,1)' : 'rgba(215,255,248,0.95)');
      coreG.addColorStop(0.5, chg ? 'rgba(255,130,60,0.95)' : 'rgba(56,180,180,0.9)');
      coreG.addColorStop(1, 'rgba(6,26,26,0.85)');
      ctx.fillStyle = coreG;
      ctx.beginPath();
      ctx.ellipse(0, 0, R * 0.18, R * 0.24, 0, 0, TAU);
      ctx.fill();
      drawGlow(chg ? glowOrange : glowCyan, 0, 0, R * 0.8, chg ? 0.9 : 0.4);

      // 两只巨钳：关节在壳下两侧，钳子整体朝下外，上下两片颚张开
      for (var cp = -1; cp <= 1; cp += 2) {
        ctx.save();
        ctx.translate(cp * R * 0.66, R * 0.32);
        ctx.scale(cp, 1);
        // 前臂
        ctx.strokeStyle = 'rgba(96,126,120,0.95)';
        ctx.lineWidth = R * 0.15;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.quadraticCurveTo(R * 0.32, R * 0.06, R * 0.50, R * 0.20);
        ctx.stroke();
        // 关节球
        ctx.fillStyle = 'rgba(152,182,174,0.92)';
        ctx.beginPath();
        ctx.arc(0, 0, R * 0.105, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(210,255,245,0.5)';
        ctx.lineWidth = 2;
        ctx.stroke();
        // 钳口
        ctx.save();
        ctx.translate(R * 0.54, R * 0.22);
        ctx.rotate(0.40);
        // 下颚（深色，压出体积）
        ctx.fillStyle = 'rgba(96,130,124,0.98)';
        ctx.beginPath();
        ctx.ellipse(R * 0.20, R * 0.07, R * 0.34, R * 0.13, 0.10, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(215,255,248,0.42)';
        ctx.lineWidth = 2;
        ctx.stroke();
        // 上颚（亮色，跟着节奏张合）
        ctx.save();
        ctx.translate(R * 0.02, -R * 0.06);
        ctx.rotate(-open * 0.62);
        ctx.fillStyle = 'rgba(186,220,208,0.98)';
        ctx.beginPath();
        ctx.ellipse(R * 0.21, 0, R * 0.33, R * 0.115, -0.08, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(235,255,252,0.55)';
        ctx.lineWidth = 2;
        ctx.stroke();
        // 钳齿（上下颚内侧各三颗）
        ctx.fillStyle = 'rgba(250,255,252,0.85)';
        for (var th2 = 0; th2 < 3; th2++) {
          var thx = R * 0.10 + th2 * R * 0.13;
          ctx.beginPath();
          ctx.moveTo(thx, R * 0.075);
          ctx.lineTo(thx + R * 0.05, R * 0.075);
          ctx.lineTo(thx + R * 0.025, R * 0.14);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
        // 钳口三门炮（蓄力时白亮）
        for (var gm = 0; gm < 3; gm++) {
          var gx = R * 0.14 + gm * R * 0.10;
          drawGlow(chg ? glowWhite : glowOrange, gx, R * 0.02, 26, chg ? 0.95 : 0.55);
          ctx.fillStyle = 'rgba(255,215,160,' + (chg ? 0.95 : 0.62) + ')';
          ctx.beginPath();
          ctx.arc(gx, R * 0.02, 3.8, 0, TAU);
          ctx.fill();
        }
        ctx.restore();
        ctx.restore();
      }

      // 顶部两只红灯眼
      drawGlow(glowOrange, -R * 0.34, -R * 0.5, 60, 0.75);
      drawGlow(glowOrange, R * 0.34, -R * 0.5, 60, 0.75);
      ctx.fillStyle = 'rgba(255,190,120,0.95)';
      ctx.beginPath();
      ctx.arc(-R * 0.34, -R * 0.5, 8, 0, TAU);
      ctx.arc(R * 0.34, -R * 0.5, 8, 0, TAU);
      ctx.fill();
    }

    /* 幽灯母舰：一个占了半屏的巨大伞盖，边缘挂满灯珠，底下垂十二条触须。
       放脉冲时整个伞盖会亮一下——那是全场最好认的预警 */
    function renderBossLantern(b) {
      var R = b.r;
      var pt = b.pulseT || 0;
      var flash = Math.max(0, 1 - Math.abs(pt - 2.0) / 0.55);   // 刚放完脉冲那一下
      var st = bossStage(b);

      // 大范围环境光
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.22 + 0.4 * flash;
      ctx.drawImage(glowCyan, -R * 1.9, -R * 1.4, R * 3.8, R * 3.0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';

      // 十二条触须
      for (var tn = 0; tn < 12; tn++) {
        var tp2 = (tn / 11) - 0.5;                      // -0.5 .. 0.5
        var bx0 = tp2 * R * 1.9;
        var sway = Math.sin(time * 2.2 + tn * 0.7) * R * 0.16;
        var len2 = R * (1.2 + 0.45 * Math.abs(tp2));
        ctx.strokeStyle = 'rgba(80,215,205,' + (0.45 + 0.2 * Math.sin(time * 3 + tn)) + ')';
        ctx.lineWidth = 6 - Math.abs(tp2) * 3;
        ctx.beginPath();
        ctx.moveTo(bx0 * 0.9, R * 0.42);
        ctx.quadraticCurveTo(bx0 + sway, R * 0.42 + len2 * 0.55, bx0 + sway * 1.6, R * 0.42 + len2);
        ctx.stroke();
        // 触须末端小灯
        var ex2 = bx0 + sway * 1.6, ey2 = R * 0.42 + len2;
        drawGlow(glowCyan, ex2, ey2, 26, 0.55 + 0.3 * Math.sin(time * 4 + tn * 1.3));
      }

      // 伞盖
      var dg = ctx.createRadialGradient(-R * 0.12, -R * 0.42, R * 0.08, 0, -R * 0.1, R * 1.02);
      dg.addColorStop(0, 'rgba(198,248,244,0.72)');
      dg.addColorStop(0.34, 'rgba(96,225,215,0.62)');
      dg.addColorStop(0.72, 'rgba(38,132,144,0.66)');
      dg.addColorStop(1, 'rgba(6,34,44,0.42)');
      ctx.fillStyle = dg;
      ctx.beginPath();
      ctx.ellipse(0, -R * 0.1, R, R * 0.74, 0, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(200,255,250,' + (0.45 + 0.4 * flash) + ')';
      ctx.lineWidth = 3;
      ctx.stroke();

      // 伞盖内环纹 + 放射辐条（把伞盖变成"舰体结构"而不是一团光）
      ctx.strokeStyle = 'rgba(210,255,250,0.30)';
      ctx.lineWidth = 2;
      for (var ir = 1; ir <= 3; ir++) {
        ctx.beginPath();
        ctx.ellipse(0, -R * 0.1, R * (1 - ir * 0.22), R * 0.74 * (1 - ir * 0.24), 0, 0, TAU);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(12,50,58,0.55)';
      ctx.lineWidth = 4;
      for (var rr2 = 0; rr2 < 12; rr2++) {
        var ra3 = rr2 * TAU / 12;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ra3) * R * 0.16, -R * 0.1 + Math.sin(ra3) * R * 0.12);
        ctx.lineTo(Math.cos(ra3) * R * 0.94, -R * 0.1 + Math.sin(ra3) * R * 0.68);
        ctx.stroke();
      }

      // 裙边灯珠（24 颗）
      for (var lb = 0; lb < 24; lb++) {
        var la = lb / 24 * TAU;
        var lxp = Math.cos(la) * R * 0.96, lyp = -R * 0.1 + Math.sin(la) * R * 0.7;
        var blink = 0.55 + 0.45 * Math.sin(time * 3 + lb * 0.7);
        drawGlow(glowOrange, lxp, lyp, 22, blink * (0.6 + 0.4 * flash));
        ctx.fillStyle = 'rgba(255,214,160,' + (0.5 + 0.4 * blink) + ')';
        ctx.beginPath();
        ctx.arc(lxp, lyp, 3.4, 0, TAU);
        ctx.fill();
      }

      // 中央灯塔：整圈脉冲就是从这儿出去的
      ctx.fillStyle = 'rgba(255,232,190,0.55)';
      ctx.beginPath();
      ctx.ellipse(0, -R * 0.34, R * 0.11, R * 0.17, 0, 0, TAU);
      ctx.fill();
      drawGlow(glowOrange, 0, -R * 0.34, R * 1.1, 0.30 + 0.35 * flash);
      // 蓄力（触须追踪弹前）时伞盖描红
      if (b.chargeT > 0) bossChargeWarn(b, R);
    }

    /* 沉船要塞：一整块装甲平台，两侧炮塔反向扫射，中央红核心。
       左上角有个破洞，里面透着橙光——一眼看出这是「打坏的东西」 */
    function renderBossWreck(b) {
      var R = b.r;
      var chg = b.chargeT > 0 ? 1 : 0;

      // 残骸下的暗影
      ctx.fillStyle = 'rgba(2,10,12,0.5)';
      ctx.beginPath();
      ctx.ellipse(0, R * 0.7, R * 1.15, R * 0.2, 0, 0, TAU);
      ctx.fill();

      // 主装甲
      var hg = ctx.createLinearGradient(0, -R * 0.8, 0, R * 0.72);
      hg.addColorStop(0, '#9fb2b6');
      hg.addColorStop(0.3, '#47606a');
      hg.addColorStop(0.75, '#14262c');
      hg.addColorStop(1, '#050f13');
      ctx.fillStyle = hg;
      ctx.beginPath();
      ctx.moveTo(-R * 1.08, -R * 0.46);
      ctx.lineTo(R * 1.08, -R * 0.46);
      ctx.lineTo(R * 0.84, R * 0.62);
      ctx.quadraticCurveTo(0, R * 0.78, -R * 0.84, R * 0.62);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(190,225,235,0.42)';
      ctx.lineWidth = 3;
      ctx.stroke();

      // 甲板分块
      ctx.strokeStyle = 'rgba(8,20,24,0.7)';
      ctx.lineWidth = 3;
      for (var dv = -1; dv <= 1; dv++) {
        ctx.beginPath();
        ctx.moveTo(dv * R * 0.55, -R * 0.46);
        ctx.lineTo(dv * R * 0.42, R * 0.66);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.moveTo(-R * 1.04, R * 0.06);
      ctx.lineTo(R * 1.04, R * 0.06);
      ctx.stroke();

      // 左上破洞：露出里面还在烧的橙光
      ctx.fillStyle = 'rgba(4,10,10,0.9)';
      ctx.beginPath();
      ctx.moveTo(-R * 0.92, -R * 0.34);
      ctx.lineTo(-R * 0.52, -R * 0.4);
      ctx.lineTo(-R * 0.46, -R * 0.02);
      ctx.lineTo(-R * 0.86, R * 0.04);
      ctx.closePath();
      ctx.fill();
      drawGlow(glowOrange, -R * 0.7, -R * 0.2, R * 0.55, 0.5 + 0.2 * Math.sin(time * 7));

      // 桅杆残骸（斜着一根）
      ctx.strokeStyle = 'rgba(120,140,140,0.8)';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(R * 0.42, -R * 0.42);
      ctx.lineTo(R * 0.72, -R * 0.95);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(R * 0.72, -R * 0.95);
      ctx.lineTo(R * 0.9, -R * 0.78);
      ctx.stroke();

      // 两侧旋转炮塔（挪到甲板中段、加大：这是要塞的主要火力点）
      for (var ts2 = -1; ts2 <= 1; ts2 += 2) {
        ctx.save();
        ctx.translate(ts2 * R * 0.78, R * 0.26);
        // 底座
        ctx.fillStyle = 'rgba(88,112,118,0.95)';
        ctx.beginPath();
        ctx.ellipse(0, 0, R * 0.33, R * 0.26, 0, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(190,230,235,0.5)';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        // 炮管（跟着扫射角摆）
        ctx.rotate(ts2 * Math.sin(b.turretA || 0) * 0.85 + ts2 * 0.5);
        ctx.fillStyle = 'rgba(120,148,152,0.95)';
        ctx.fillRect(-R * 0.09, 0, R * 0.18, R * 0.56);
        ctx.fillStyle = 'rgba(58,82,86,0.95)';
        ctx.fillRect(-R * 0.12, R * 0.5, R * 0.24, R * 0.14);
        // 炮口亮
        drawGlow(glowOrange, 0, R * 0.62, R * 0.42, 0.6);
        ctx.restore();
      }

      // 中央红核心（缩到甲板中心，加一圈装甲框）
      ctx.strokeStyle = 'rgba(60,86,90,0.95)';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(0, R * 0.06, R * 0.26, 0, TAU);
      ctx.stroke();
      var cg2 = ctx.createRadialGradient(-R * 0.04, 0, 3, 0, R * 0.06, R * 0.24);
      cg2.addColorStop(0, 'rgba(255,226,192,1)');
      cg2.addColorStop(0.42, chg ? 'rgba(255,120,60,1)' : 'rgba(240,88,66,0.92)');
      cg2.addColorStop(1, 'rgba(40,6,6,0.95)');
      ctx.fillStyle = cg2;
      ctx.beginPath();
      ctx.arc(0, R * 0.06, R * 0.21, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,170,120,0.7)';
      ctx.lineWidth = 2;
      ctx.stroke();
      drawGlow(glowOrange, 0, R * 0.06, R * 0.72, 0.30 + 0.28 * (chg ? 1 : 0) + 0.07 * Math.sin(time * 3));

      // 甲板上的藤壶/锈斑
      ctx.fillStyle = 'rgba(120,190,160,0.22)';
      for (var bn = 0; bn < 12; bn++) {
        var bxa = -R * 0.95 + (bn % 6) * R * 0.34;
        var bya = R * 0.34 + Math.floor(bn / 6) * R * 0.14;
        ctx.beginPath();
        ctx.arc(bxa, bya, 4 + (bn % 3), 0, TAU);
        ctx.fill();
      }

      if (b.chargeT > 0) bossChargeWarn(b, R);
    }

    /* 棘轮君王：一颗占了半屏的巨型刺球，刺分两层、整圈缓慢自转。
       中间一只大眼，每次放射前瞳孔会缩一下 */
    function renderBossUrchin(b) {
      var R = b.r;
      var chg = Math.max(0, 1 - (b.spikeT || 0) / 0.7);
      var spin = b.spin || 0;

      // 外层光晕（紫红）
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.18 + 0.3 * chg;
      ctx.drawImage(glowPurple, -R * 1.9, -R * 1.9, R * 3.8, R * 3.8);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';

      // 支体
      var ug = ctx.createRadialGradient(-R * 0.22, -R * 0.3, R * 0.06, 0, 0, R * 0.95);
      ug.addColorStop(0, '#b88298');
      ug.addColorStop(0.42, '#5c2f45');
      ug.addColorStop(0.78, '#2a1124');
      ug.addColorStop(1, '#0b0410');
      ctx.fillStyle = ug;
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.9, 0, TAU);
      ctx.fill();

      // 内层短刺（缓慢反向转）
      ctx.save();
      ctx.rotate(-spin * 0.5);
      ctx.strokeStyle = 'rgba(255,175,210,0.55)';
      ctx.lineWidth = 3;
      for (var s1 = 0; s1 < 18; s1++) {
        var a1 = s1 * TAU / 18;
        var l1 = R * (0.95 + 0.1 * Math.sin(time * 3 + s1));
        ctx.beginPath();
        ctx.moveTo(Math.cos(a1) * R * 0.6, Math.sin(a1) * R * 0.6);
        ctx.lineTo(Math.cos(a1) * l1, Math.sin(a1) * l1);
        ctx.stroke();
      }
      ctx.restore();

      // 外层长刺（24 根，跟着 spin 转，发射前拉长变亮）
      ctx.save();
      ctx.rotate(spin);
      for (var s2 = 0; s2 < 24; s2++) {
        var a2 = s2 * TAU / 24;
        var l2 = R * (1.18 + 0.24 * chg);
        var cxx = Math.cos(a2), cyy = Math.sin(a2);
        // 刺根粗、刺尖细：用实心三角画出「骨刺」的厚度，而不是一根细线
        var nx2 = -cyy, ny2 = cxx;
        var bxx = cxx * R * 0.80, byy = cyy * R * 0.80;
        var hw = R * (0.075 + 0.02 * chg);
        ctx.fillStyle = chg > 0.4
          ? 'rgba(255,226,240,' + (0.62 + 0.34 * chg) + ')'
          : 'rgba(158,132,156,0.86)';
        ctx.beginPath();
        ctx.moveTo(bxx + nx2 * hw, byy + ny2 * hw);
        ctx.lineTo(cxx * l2, cyy * l2);
        ctx.lineTo(bxx - nx2 * hw, byy - ny2 * hw);
        ctx.closePath();
        ctx.fill();
        // 刺的一侧留点亮边
        ctx.strokeStyle = 'rgba(255,235,250,0.45)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(bxx + nx2 * hw, byy + ny2 * hw);
        ctx.lineTo(cxx * l2, cyy * l2);
        ctx.stroke();
        // 刺尖
        if (s2 % 2 === 0) drawGlow(chg > 0.4 ? glowOrange : glowWhite, cxx * l2, cyy * l2, 20, 0.35 + 0.45 * chg);
      }
      ctx.restore();

      // 中央巨眼：白眼球 + 紫瞳 + 血丝
      ctx.fillStyle = 'rgba(248,248,240,0.9)';
      ctx.beginPath();
      ctx.ellipse(0, 0, R * 0.44, R * 0.38, 0, 0, TAU);
      ctx.fill();
      // 血丝
      ctx.strokeStyle = 'rgba(190,60,80,0.5)';
      ctx.lineWidth = 2;
      for (var vn = 0; vn < 7; vn++) {
        var va = vn * TAU / 7 + 0.3;
        ctx.beginPath();
        ctx.moveTo(Math.cos(va) * R * 0.4, Math.sin(va) * R * 0.34);
        ctx.lineTo(Math.cos(va) * R * 0.24, Math.sin(va) * R * 0.2);
        ctx.stroke();
      }
      // 瞳孔（放射前收缩）
      var pr2 = R * (0.2 - 0.06 * chg);
      ctx.fillStyle = 'rgba(26,6,30,0.95)';
      ctx.beginPath();
      ctx.arc(0, 0, pr2, 0, TAU);
      ctx.fill();
      drawGlow(glowPurple, 0, 0, R * 0.9, 0.35 + 0.3 * chg);
      // 高光
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      ctx.beginPath();
      ctx.arc(-pr2 * 0.35, -pr2 * 0.4, pr2 * 0.3, 0, TAU);
      ctx.fill();

      // 球体外圈描边，压住边界
      ctx.strokeStyle = 'rgba(255,190,220,0.5)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(0, 0, R * 0.9, 0, TAU);
      ctx.stroke();
    }

    /* ---------------- 子弹 ---------------- */
    /* 子弹选型：把原来那套颜色分支，翻译成「用哪张弹体贴图 + 多长」。
     * 优先级跟原代码一致（召唤僚机 > 僚机 > 狂化/过载 > 元素 > 飞船弹种）。 */
    function bulletArtPick(b) {
      var key = 'blt_c', h = 40;
      if (b.gun === 'ultIce') { key = 'blt_ice'; h = 110; }
      else if (b.gun === 'ultShell') { key = 'blt_shell'; h = 96; }
      else if (b.gun === 'ultHowl') { key = 'blt_howl'; h = 136; }
      else if (b.gun === 'ultPulse') { key = 'blt_pulse'; h = 74; }
      else if (b.gun === 'ultMaw') { key = 'blt_maworb'; h = 132; }
      else if (b.gun === 'ultBolt') { key = 'blt_bolt'; h = 88; }
      else if (b.gun === 'sumTide') { key = 'blt_c'; h = 36; }
      else if (b.gun === 'sumHound') { key = 'blt_o'; h = 32; }
      else if (b.gun === 'sumMaw') { key = 'blt_k'; h = 62; }
      else if (b.gun === 'sumRift') { key = 'blt_p'; h = 46; }
      else if (b.wing) {
        key = b.wing === 1 ? 'blt_i' : (b.wing === 2 ? 'blt_o' : 'blt_k');
        h = 30;
      } else if (b.frz) { key = 'blt_o'; h = 58; }
      else if (b.ov) { key = 'blt_w'; h = 52; }
      else if (b.elem === 'flame') { key = 'blt_o'; h = 44; }
      else if (b.elem === 'frost') { key = 'blt_i'; h = 44; }
      else if (b.elem === 'arc') { key = 'blt_p'; h = 44; }
      else if (b.ship === 5) { key = 'blt_star'; h = 78; }
      else if (b.ship === 6) { key = 'blt_tide'; h = 72; }
      else if (b.ship === 7) { key = 'blt_void'; h = 96; }
      else if (b.gun === 'spread') { key = 'blt_hunt'; h = 56; }
      else if (b.gun === 'homing') { key = 'blt_lamp'; h = 64; }
      else if (b.gun === 'heavy') { key = 'blt_maw'; h = 100; }
      else if (b.gun === 'beam') { key = 'blt_abyss'; h = 74; }
      return { key: key, h: h };
    }

    // 画一发弹；贴图没就绪返回 false，让原来的矢量弹体接上
    function drawBulletArt(b) {
      var pick = bulletArtPick(b);
      var a = BULLET_ART[pick.key];
      if (!a || !a.ok || !a.el) return false;
      var wRatio = (a.el.width || 27) / (a.el.height || 162);
      var len = pick.h, wid = Math.max(4, len * wRatio);
      var gl = SHIP_GLOW[a.glow] || glowCyan;
      if (a.axis === 'x') {
        // 这批贴图长轴朝右，飞行方向已经由外层 rotate(ang) 对齐，直接画
        var hh = Math.max(4, pick.h * ((a.el.height || 1) / (a.el.width || 1)));
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.55;
        drawGlow(gl, -pick.h * 0.40, 0, pick.h * 0.85, 0.55);
        ctx.globalAlpha = 1;
        ctx.drawImage(a.el, -pick.h * 0.5, -hh * 0.5, pick.h, hh);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        return true;
      }
      ctx.rotate(Math.PI / 2);                 // 贴图长轴朝上，转到飞行方向
      // 弹体后方的淡尾（叠加混合，读作「速度拖尾」）
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.55;
      drawGlow(gl, -len * 0.55, 0, len * 0.72, 0.55);
      ctx.globalAlpha = 1;
      ctx.drawImage(a.el, -wid * 0.5, -len * 0.5, wid, len);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      return true;
    }

    /* 合成激光的光柱：外层青蓝、内芯白，向上渐隐，带一点电流抖动 */
    function renderUltBeam() {
      if (ultBeamT <= 0) return;
      var a = Math.min(1, ultBeamT * 2.2);
      var jit = (Math.random() - 0.5) * 8;
      var topY = 0, botY = player.y - 30;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      var g = ctx.createLinearGradient(ultBeamX, botY, ultBeamX, topY);
      g.addColorStop(0, 'rgba(190,250,255,' + (0.55 * a) + ')');
      g.addColorStop(0.45, 'rgba(120,220,255,' + (0.38 * a) + ')');
      g.addColorStop(1, 'rgba(70,150,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(ultBeamX - 44 + jit, topY, 88, botY - topY);
      var g2 = ctx.createLinearGradient(ultBeamX, botY, ultBeamX, topY);
      g2.addColorStop(0, 'rgba(255,255,255,' + (0.85 * a) + ')');
      g2.addColorStop(0.5, 'rgba(230,255,255,' + (0.55 * a) + ')');
      g2.addColorStop(1, 'rgba(200,240,255,0)');
      ctx.fillStyle = g2;
      ctx.fillRect(ultBeamX - 9, topY, 18, botY - topY);
      // 光束起点的一圈爆光
      ctx.globalAlpha = a;
      drawGlow(glowCyan, ultBeamX, botY, 150, 0.75);
      ctx.globalAlpha = 1;
      ctx.restore();
    }

    /* 裂空横斩的观感：一条横贯全屏的白刃往上扫，带一层渐隐的冷光 */
    function renderUltSweep() {
      if (ultSweepT <= 0) return;
      var a = Math.min(1, ultSweepT * 2.4);
      var y = ultSweepY;
      if (y < -120 || y > H + 60) return;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      var g = ctx.createLinearGradient(0, y, 0, y - 100);
      g.addColorStop(0, 'rgba(210,245,255,' + (0.62 * a) + ')');
      g.addColorStop(0.45, 'rgba(120,200,255,' + (0.32 * a) + ')');
      g.addColorStop(1, 'rgba(90,150,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, y - 100, W, 100);
      ctx.fillStyle = 'rgba(255,255,255,' + (0.88 * a) + ')';
      ctx.fillRect(0, y - 3, W, 7);
      ctx.globalAlpha = a;
      drawGlow(glowCyan, W * 0.5, y, 560, 0.5);
      ctx.globalAlpha = 1;
      ctx.restore();
    }

    /* 星陨：一条橙白尾焰从上往下砸，落地那一下交给粒子/冲击环 */
    function renderUltMeteors() {
      if (!ultMeteors.length) return;
      for (var i = 0; i < ultMeteors.length; i++) {
        var m = ultMeteors[i];
        var headR = m.r * (m.main ? 0.52 : 0.42);
        ctx.save();
        // 余烬拖尾：一串渐隐的火星，比一条长条更像烧着的石头
        for (var k = 7; k >= 1; k--) {
          var f = k / 8;
          var rr = headR * (0.85 - f * 0.62) * (m.main ? 1.45 : 1);
          ctx.fillStyle = 'rgba(255,' + Math.round(180 - f * 70) + ',' + Math.round(110 - f * 55) + ',' + (0.62 * (1 - f) + 0.1) + ')';
          ctx.beginPath();
          ctx.arc(m.x + Math.sin((m.y + k * 41) * 0.05) * 5, m.y - k * 30, rr, 0, TAU);
          ctx.fill();
        }
        // 短亮焰尾
        var tailLen = 210;
        var g = ctx.createLinearGradient(m.x, m.y - tailLen, m.x, m.y + 8);
        g.addColorStop(0, 'rgba(255,60,15,0)');
        g.addColorStop(0.5, 'rgba(255,90,25,0.55)');
        g.addColorStop(1, 'rgba(255,220,120,0.95)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(m.x - headR * 0.2, m.y - tailLen);
        ctx.lineTo(m.x + headR * 0.2, m.y - tailLen);
        ctx.lineTo(m.x + headR * 0.9, m.y + 8);
        ctx.lineTo(m.x - headR * 0.9, m.y + 8);
        ctx.closePath();
        ctx.fill();
        ctx.globalCompositeOperation = 'lighter';
        drawGlow(glowOrange, m.x, m.y, m.r * (m.main ? 2.4 : 1.7), 0.85);
        ctx.restore();
        // 陨石本体：深色岩壳 + 白热裂缝，正常混合（用叠加会被背景冲成米色）
        ctx.save();
        var rock = ctx.createRadialGradient(
          m.x - headR * 0.3, m.y - headR * 0.3, headR * 0.1,
          m.x, m.y, headR
        );
        rock.addColorStop(0, '#fff8d8');
        rock.addColorStop(0.35, '#ffcf7a');
        rock.addColorStop(0.62, '#e06a2a');
        rock.addColorStop(0.85, '#8f3517');
        rock.addColorStop(1, 'rgba(60,22,10,0.92)');
        ctx.fillStyle = rock;
        ctx.beginPath();
        ctx.arc(m.x, m.y, headR, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,190,120,0.55)';
        ctx.lineWidth = 2.5;
        ctx.stroke();
        // 熔融的核心：让岩壳看起来在烧，而不是一颗巧克力球
        ctx.fillStyle = 'rgba(255,235,170,0.85)';
        ctx.beginPath();
        ctx.arc(m.x - headR * 0.05, m.y - headR * 0.08, headR * 0.4, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,168,70,0.55)';
        ctx.beginPath();
        ctx.arc(m.x + headR * 0.18, m.y + headR * 0.16, headR * 0.22, 0, TAU);
        ctx.fill();
        ctx.restore();
        // 落点预警圈：提前告诉玩家「这一发要砸哪」
        if (m.y > m.ty - 520) {
          ctx.save();
          ctx.globalAlpha = 0.28 + 0.20 * Math.sin(time * 9);
          ctx.strokeStyle = m.main ? 'rgba(255,220,150,0.9)' : 'rgba(255,170,110,0.8)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(m.x, m.ty, m.r * 0.9, 0, TAU);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    /* 潮墙：一条横贯全屏的水带 + 白色浪头，往上推 */
    function renderUltWaves() {
      if (!ultWaves.length) return;
      for (var i = 0; i < ultWaves.length; i++) {
        var w = ultWaves[i];
        var y = w.y;
        if (y < -260 || y > H + 260) continue;
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        var g = ctx.createLinearGradient(0, y + 150, 0, y - 170);
        g.addColorStop(0, 'rgba(40,160,180,0)');
        g.addColorStop(0.45, 'rgba(70,215,225,0.30)');
        g.addColorStop(0.78, 'rgba(140,250,250,0.55)');
        g.addColorStop(1, 'rgba(235,255,255,0.85)');
        ctx.fillStyle = g;
        ctx.fillRect(0, y - 170, W, 320);
        // 浪头：一排高低起伏的白线
        ctx.strokeStyle = 'rgba(240,255,255,0.9)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        for (var x = 0; x <= W; x += 40) {
          var yy = y - 150 + Math.sin(x * 0.017 + time * 7) * 16;
          if (x === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
        }
        ctx.stroke();
        // 水沫
        for (var sp = 0; sp < 10; sp++) {
          var px = rand(0, W), py = y - 150 + rand(-26, 26);
          drawGlow(glowCyan, px, py, 20 + rand(0, 14), 0.35);
        }
        ctx.restore();
      }
    }

    /* 虚空坍缩：中心的黑球 + 紫色吸积盘，吸的时候整屏压暗 */
    function renderUltVoid() {
      if (ultVoidT <= 0) return;
      var a = Math.min(1, ultVoidT / 0.4);
      var rad = 300 + Math.sin(time * 5) * 26;
      ctx.save();
      // 整屏压暗，突出「被吸进去了」
      ctx.fillStyle = 'rgba(6,2,16,' + (0.30 * a) + ')';
      ctx.fillRect(0, 0, W, H);
      var g = ctx.createRadialGradient(ultVoidX, ultVoidY, 8, ultVoidX, ultVoidY, rad);
      g.addColorStop(0, 'rgba(3,0,8,' + (0.96 * a) + ')');
      g.addColorStop(0.45, 'rgba(28,6,52,' + (0.86 * a) + ')');
      g.addColorStop(0.78, 'rgba(78,24,130,' + (0.42 * a) + ')');
      g.addColorStop(1, 'rgba(120,60,200,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(ultVoidX, ultVoidY, rad, 0, TAU);
      ctx.fill();
      // 吸积盘：三条不同速度的紫弧
      ctx.globalCompositeOperation = 'lighter';
      for (var s = 0; s < 3; s++) {
        ctx.strokeStyle = 'rgba(190,140,255,' + (0.35 + s * 0.12) * a + ')';
        ctx.lineWidth = 6 - s * 1.6;
        ctx.beginPath();
        for (var t2 = 0; t2 <= 40; t2++) {
          var aa = t2 / 40 * TAU + time * (3.4 + s * 1.6) + s * 1.4;
          var rr = (rad * 0.62) + s * 24 + Math.sin(aa * 3 + s) * 12;
          var xx = ultVoidX + Math.cos(aa) * rr;
          var yy2 = ultVoidY + Math.sin(aa) * rr * 0.82;
          if (t2 === 0) ctx.moveTo(xx, yy2); else ctx.lineTo(xx, yy2);
        }
        ctx.stroke();
      }
      ctx.globalAlpha = 0.9 * a;
      drawGlow(glowPurple, ultVoidX, ultVoidY, rad * 0.9, 0.5);
      ctx.restore();
    }

    function renderBullets() {
      var ba = bullets.active;
      for (var i = 0; i < ba.length; i++) {
        var b = ba[i];
        // 弹体必须按轨迹方向旋转：索敌是全向的，原来固定朝上画，斜着飞出去看着就像脱靶
        var ang = Math.atan2(b.vy, b.vx);
        var len = b.ov ? 52 : (b.frz ? 60 : 40);
        var wid = b.ov ? 7 : (b.frz ? 8 : 5);
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.rotate(ang);

        // 大招弹的专属光效：吞噬球的漩涡、围猎刃的斩光、声呐点的扩散晕
        if (b.gun === 'ultMaw') {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = 0.55;
          drawGlow(glowVoid, 0, 0, b.r * 3.4, 0.85);
          ctx.globalAlpha = 1;
          ctx.strokeStyle = 'rgba(190,130,255,0.6)';
          ctx.lineWidth = 4;
          for (var sw = 0; sw < 3; sw++) {
            ctx.beginPath();
            ctx.arc(0, 0, b.r * (1.5 + sw * 0.18), time * 3.4 + sw * 2.1, time * 3.4 + sw * 2.1 + 2.2);
            ctx.stroke();
          }
          ctx.globalCompositeOperation = 'source-over';
        } else if (b.gun === 'ultHowl') {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = 0.75;
          drawGlow(glowOrange, -20, 0, 100, 0.55);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
        } else if (b.gun === 'ultPulse') {
          ctx.globalCompositeOperation = 'lighter';
          ctx.globalAlpha = 0.6;
          drawGlow(glowCyan, 0, 0, 64, 0.55);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = 'source-over';
        }

        // 有素材就直接贴图，没就绪再走下面这套矢量弹体
        if (drawBulletArt(b)) { ctx.restore(); continue; }

        // 狂化期的弹体是金白色，和普通青弹、过载白弹区分开；
        // 元素流派的弹体染色：火=橙、冰=浅蓝、雷=紫蓝，一眼看出这局主炮在打什么
        var spr = b.frz ? glowOrange : (b.ov ? glowWhite : glowCyan);
        var headCol = b.frz ? 'rgba(255,240,200,1)' : (b.ov ? 'rgba(255,255,255,1)' : 'rgba(205,255,248,0.98)');
        var trailCol = b.frz ? 'rgba(255,200,120,0.30)' : (b.ov ? 'rgba(210,255,250,0.30)' : 'rgba(120,240,225,0.24)');
        var coreCol = b.frz ? 'rgba(255,215,150,0.55)' : (b.ov ? 'rgba(230,255,252,0.55)' : 'rgba(150,250,238,0.4)');
        if (!b.frz && !b.ov) {
          if (b.elem === 'flame') {
            spr = glowOrange; headCol = 'rgba(255,236,200,1)';
            trailCol = 'rgba(255,150,80,0.32)'; coreCol = 'rgba(255,190,120,0.5)';
          } else if (b.elem === 'frost') {
            spr = glowWhite; headCol = 'rgba(226,248,255,1)';
            trailCol = 'rgba(150,215,255,0.32)'; coreCol = 'rgba(190,235,255,0.5)';
          } else if (b.elem === 'arc') {
            spr = glowPurple; headCol = 'rgba(226,220,255,1)';
            trailCol = 'rgba(160,150,255,0.32)'; coreCol = 'rgba(200,190,255,0.5)';
          }
        }
        // 换飞船＝换一种子弹长相：颜色、尺寸、造型一起变，抬头就知道自己在坐哪艘船
        if (!b.frz && !b.ov && !b.wing) {
          if (b.gun === 'spread') {
            spr = glowOrange; headCol = 'rgba(255,238,210,1)';
            trailCol = 'rgba(255,140,70,0.30)'; coreCol = 'rgba(255,182,112,0.52)';
            len = 34; wid = 4.2;
          } else if (b.gun === 'homing') {
            spr = glowPurple; headCol = 'rgba(228,178,255,1)';
            trailCol = 'rgba(172,104,255,0.42)'; coreCol = 'rgba(208,150,255,0.62)';
            len = 46; wid = 5.6;
          } else if (b.gun === 'heavy') {
            spr = glowOrange; headCol = 'rgba(255,252,238,1)';
            trailCol = 'rgba(255,196,116,0.36)'; coreCol = 'rgba(255,226,158,0.56)';
            len = 74; wid = 12;
          } else if (b.gun === 'beam') {
            spr = glowPurple; headCol = 'rgba(186,240,255,1)';
            trailCol = 'rgba(96,182,255,0.42)'; coreCol = 'rgba(158,126,255,0.58)';
            len = 58; wid = 4;
          }
        }
        // 僚机弹：短一截、按弹种染色，和主炮的青白弹流一眼分得开
        if (b.wing) {
          len = 30; wid = 5;
          if (b.wing === 1) {
            spr = glowWhite; headCol = 'rgba(185,238,255,1)';
            trailCol = 'rgba(110,200,255,0.36)'; coreCol = 'rgba(170,228,255,0.55)';
          } else if (b.wing === 2) {
            spr = glowOrange; headCol = 'rgba(255,224,176,1)';
            trailCol = 'rgba(255,150,70,0.38)'; coreCol = 'rgba(255,192,112,0.55)';
          } else {
            spr = glowPurple; headCol = 'rgba(255,208,234,1)';
            trailCol = 'rgba(255,110,175,0.38)'; coreCol = 'rgba(255,172,212,0.55)';
          }
        }
        // 召唤僚机的弹：每种编队一个颜色，屏幕上能看出「这一发是谁打的」
        if (b.gun === 'sumTide' || b.gun === 'sumHound' || b.gun === 'sumMaw' || b.gun === 'sumRift') {
          if (b.gun === 'sumTide') {
            spr = glowCyan; headCol = 'rgba(190,255,252,1)';
            trailCol = 'rgba(90,230,225,0.34)'; coreCol = 'rgba(150,250,245,0.55)';
            len = 34; wid = 5;
          } else if (b.gun === 'sumHound') {
            spr = glowOrange; headCol = 'rgba(255,214,170,1)';
            trailCol = 'rgba(255,120,60,0.36)'; coreCol = 'rgba(255,170,110,0.55)';
            len = 30; wid = 4.6;
          } else if (b.gun === 'sumMaw') {
            spr = glowPurple; headCol = 'rgba(255,168,220,1)';
            trailCol = 'rgba(210,60,140,0.4)'; coreCol = 'rgba(255,130,190,0.6)';
            len = 64; wid = 12;
          } else {
            spr = glowPurple; headCol = 'rgba(226,210,255,1)';
            trailCol = 'rgba(150,110,255,0.4)'; coreCol = 'rgba(196,170,255,0.6)';
            len = 46; wid = 5;
          }
        }
        // 拖尾：一条减淡的长条，让「射程」看得出来
        ctx.fillStyle = trailCol;
        ctx.fillRect(-len, -wid * 0.42, len, wid * 0.84);
        ctx.fillStyle = coreCol;
        ctx.fillRect(-len * 0.55, -wid * 0.6, len * 0.55, wid * 1.2);

        // 弹头：按飞船走不同造型
        if (b.gun === 'sumTide') {
          // 潮汐卫：新月水刃
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.arc(wid * 1.2, 0, wid * 2.2, -1.1, 1.1);
          ctx.arc(-wid * 0.2, 0, wid * 2.2, 1.0, -1.0, true);
          ctx.closePath();
          ctx.fill();
          drawGlow(spr, 0, 0, 20, 0.7);
        } else if (b.gun === 'sumHound') {
          // 猎犬：小獠牙
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.moveTo(wid * 2.4, 0);
          ctx.lineTo(-wid * 1.6, -wid * 0.7);
          ctx.lineTo(-wid * 2.4, 0);
          ctx.lineTo(-wid * 1.6, wid * 0.7);
          ctx.closePath();
          ctx.fill();
          drawGlow(spr, 0, 0, 18, 0.7);
        } else if (b.gun === 'sumMaw') {
          // 巨颚：嗜血大核，外圈紫环
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.arc(0, 0, wid * 1.8, 0, TAU);
          ctx.fill();
          ctx.strokeStyle = 'rgba(210,90,255,0.85)';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(0, 0, wid * 2.9, 0, TAU);
          ctx.stroke();
          drawGlow(spr, 0, 0, 52, 0.95);
        } else if (b.gun === 'sumRift') {
          // 残影：斜切双梭
          ctx.strokeStyle = headCol;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(wid * 3.4, 0); ctx.lineTo(-wid * 2.6, 0);
          ctx.stroke();
          ctx.strokeStyle = 'rgba(190,150,255,0.75)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(wid * 1.6, -wid * 1.5); ctx.lineTo(-wid * 1.8, wid * 1.5);
          ctx.stroke();
          drawGlow(spr, 0, 0, 22, 0.7);
        } else if (b.gun === 'heavy' && !b.wing) {
          // 巨口：白热重核 + 外圈金环。做小一点——之前 38px 的白椭圆铺在屏上
          // 像一块块胶布，把怪全糊住了
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.ellipse(0, 0, wid * 2.1, wid * 1.35, 0, 0, TAU);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255,214,150,0.75)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.ellipse(0, 0, wid * 3.0, wid * 1.95, 0, 0, TAU);
          ctx.stroke();
          drawGlow(spr, 0, 0, 34, 0.85);
        } else if (b.gun === 'homing' && !b.wing) {
          // 灯鲸：圆头液滴 + 呼吸光晕
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.arc(wid * 0.8, 0, wid * 1.9, 0, TAU);
          ctx.fill();
          drawGlow(spr, 0, 0, 26 + 4 * Math.sin(time * 9 + b.t * 8), 0.8);
        } else if (b.gun === 'spread' && !b.wing) {
          // 猎杀者：细獠牙，前尖后分叉
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.moveTo(wid * 2.6, 0);
          ctx.lineTo(-wid * 1.8, -wid * 0.62);
          ctx.lineTo(-wid * 0.5, 0);
          ctx.lineTo(-wid * 1.8, wid * 0.62);
          ctx.closePath();
          ctx.fill();
          drawGlow(spr, 0, 0, 16, 0.62);
        } else if (b.gun === 'beam' && !b.wing) {
          // 深渊：细长光梭，尾端收成一点
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.moveTo(wid * 3.0, 0);
          ctx.lineTo(-wid * 0.6, -wid * 0.8);
          ctx.lineTo(-wid * 3.4, 0);
          ctx.lineTo(-wid * 0.6, wid * 0.8);
          ctx.closePath();
          ctx.fill();
          drawGlow(spr, 0, 0, 15, 0.55);
        } else {
          // 默认（深潜者 / 僚机弹 / 狂化过载）：尖头 + 亮点
          ctx.fillStyle = headCol;
          ctx.beginPath();
          ctx.moveTo(wid * 1.6, 0);
          ctx.lineTo(-wid * 2.2, -wid);
          ctx.lineTo(-wid * 2.2, wid);
          ctx.closePath();
          ctx.fill();
          drawGlow(spr, 0, 0, b.frz ? 26 : (b.ov ? 22 : 16), b.frz ? 0.95 : (b.ov ? 0.9 : 0.62));
        }

        // 追踪弹加一圈淡青描边，一眼能看出它跟别的不一样
        if (b.homing > 0) {
          ctx.strokeStyle = 'rgba(120,255,210,0.5)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(wid * 1.6, 0);
          ctx.lineTo(-wid * 2.2, -wid);
          ctx.lineTo(-wid * 2.2, wid);
          ctx.closePath();
          ctx.stroke();
        }
        ctx.restore();
      }
      var eb = eBullets.active;
      for (var j = 0; j < eb.length; j++) {
        var e = eb[j];
        var er = e.r || 12;
        // 敌弹改成「洋红发光体」：在青绿色海景里最扎眼，弹幕一多就是一片玫红帘子
        if (e.kind === 1) {
          // 瞄准弹：菱形短针 + 白热芯，看得出「这是朝我来的」
          var ea = Math.atan2(e.vy || 1, e.vx || 0);
          ctx.save();
          ctx.translate(e.x, e.y);
          ctx.rotate(ea);
          ctx.globalCompositeOperation = 'lighter';
          drawGlow(glowPink, 0, 0, er * 2.4, 0.85);
          ctx.fillStyle = 'rgba(255,110,180,0.92)';
          ctx.beginPath();
          ctx.moveTo(er * 2.0, 0); ctx.lineTo(0, -er * 0.85);
          ctx.lineTo(-er * 1.1, 0); ctx.lineTo(0, er * 0.85);
          ctx.closePath(); ctx.fill();
          ctx.fillStyle = 'rgba(255,245,252,0.98)';
          ctx.beginPath(); ctx.arc(er * 0.35, 0, er * 0.42, 0, TAU); ctx.fill();
          ctx.globalCompositeOperation = 'source-over';
          ctx.restore();
        } else {
          // 普通弹：玫红球，外圈半透光晕 + 白色高光点，叠成一整片像珊瑚虫卵
          ctx.globalCompositeOperation = 'lighter';
          drawGlow(glowPink, e.x, e.y, er * 3.1, 0.9);
          ctx.globalCompositeOperation = 'source-over';
          ctx.fillStyle = 'rgba(255,70,150,0.55)';
          ctx.beginPath(); ctx.arc(e.x, e.y, er * 1.34, 0, TAU); ctx.fill();
          ctx.fillStyle = 'rgba(255,150,205,0.95)';
          ctx.beginPath(); ctx.arc(e.x, e.y, er * 0.92, 0, TAU); ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.96)';
          ctx.beginPath(); ctx.arc(e.x - er * 0.30, e.y - er * 0.30, er * 0.34, 0, TAU); ctx.fill();
        }
      }
    }

    /* ---------------- 粒子 ---------------- */
    // 技能特效：闪电用双重描边（内细亮 + 外粗暗），火花用叠加混合，
    // 这一层的存在就是为了让「我点的是电弧」在屏幕上说得出来
    function renderSkillFx() {
      // 火墙：橙色跳动的地面火圈，3 秒后熄灭
      for (var fi = 0; fi < fireWalls.length; fi++) {
        var fw = fireWalls[fi];
        var fk = 1 - fw.t / 3.0;
        var fr = fw.r * (0.86 + 0.14 * Math.sin(time * 9 + fi));
        ctx.globalCompositeOperation = 'lighter';
        var fgr = ctx.createRadialGradient(fw.x, fw.y, 0, fw.x, fw.y, fr);
        fgr.addColorStop(0, 'rgba(255,170,70,' + (0.34 * fk).toFixed(3) + ')');
        fgr.addColorStop(0.55, 'rgba(255,110,40,' + (0.18 * fk).toFixed(3) + ')');
        fgr.addColorStop(1, 'rgba(255,80,20,0)');
        ctx.fillStyle = fgr;
        ctx.beginPath();
        ctx.arc(fw.x, fw.y, fr, 0, TAU);
        ctx.fill();
        // 外沿一圈火星，让边界清楚
        ctx.strokeStyle = 'rgba(255,190,110,' + (0.5 * fk).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(fw.x, fw.y, fr, 0, TAU);
        ctx.stroke();
        ctx.globalCompositeOperation = 'source-over';
      }

      // 冻结：给被冻住的敌人套一层冰壳
      var fea = enemies.active;
      for (var ei2 = 0; ei2 < fea.length; ei2++) {
        var en2 = fea[ei2];
        if (!en2.frzT || en2.frzT <= 0) continue;
        var fk2 = Math.min(1, en2.frzT / 0.5);
        var er = en2.r + 10;
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = 'rgba(150,225,255,' + (0.22 * fk2).toFixed(2) + ')';
        ctx.beginPath();
        ctx.arc(en2.x, en2.y, er, 0, TAU);
        ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = 'rgba(210,248,255,' + (0.9 * fk2).toFixed(2) + ')';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        for (var hv = 0; hv < 6; hv++) {
          var ha = time * 0.5 + hv * TAU / 6;
          var hx2 = en2.x + Math.cos(ha) * er;
          var hy2 = en2.y + Math.sin(ha) * er;
          if (hv === 0) ctx.moveTo(hx2, hy2); else ctx.lineTo(hx2, hy2);
        }
        ctx.closePath();
        ctx.stroke();
      }

      for (var i = 0; i < bolts.length; i++) {
        var bo = bolts[i];
        var k = 1 - bo.a / bo.ttl;
        if (k <= 0) continue;
        var segs = 7;
        var dx = bo.x2 - bo.x1, dy = bo.y2 - bo.y1;
        var nl = Math.sqrt(dx * dx + dy * dy) || 1;
        var nx = -dy / nl, ny = dx / nl;
        var pts = [[bo.x1, bo.y1]];
        for (var s = 1; s < segs; s++) {
          var t = s / segs;
          // 中段抖得最狠、两端收拢：像真的电，而不是一条折线弹簧
          var amp = Math.sin(t * Math.PI) * bo.jit;
          var jf = (Math.random() - 0.5) * amp;
          pts.push([bo.x1 + dx * t + nx * jf, bo.y1 + dy * t + ny * jf]);
        }
        pts.push([bo.x2, bo.y2]);
        for (var pass = 0; pass < 3; pass++) {
          ctx.beginPath();
          ctx.moveTo(pts[0][0], pts[0][1]);
          for (var pi = 1; pi < pts.length; pi++) ctx.lineTo(pts[pi][0], pts[pi][1]);
          if (pass === 2) {
            // 白芯：电弧中间那条亮线，密集弹幕里也认得出这是电
            ctx.strokeStyle = 'rgba(255,255,255,' + (0.85 * k).toFixed(2) + ')';
            ctx.lineWidth = Math.max(1, bo.w * 0.45);
          } else {
            ctx.strokeStyle = bo.col + (pass === 0 ? (0.30 * k) : (0.95 * k)).toFixed(2) + ')';
            ctx.lineWidth = pass === 0 ? bo.w * 2.8 : bo.w * 1.0;
          }
          ctx.stroke();
        }
        // 分叉：从折线中段岔出去一小截，闪电才不是一根光滑的折线
        if (bo.w >= 3) {
          var forkN = bo.w >= 6 ? 3 : 1;
          for (var fk = 0; fk < forkN; fk++) {
            var fp0 = pts[1 + ((Math.random() * (pts.length - 2)) | 0)];
            var fang = Math.atan2(dy, dx) + (Math.random() < 0.5 ? -1 : 1) * rand(0.5, 1.1);
            var flen = nl * rand(0.10, 0.22);
            ctx.strokeStyle = bo.col + (0.55 * k).toFixed(2) + ')';
            ctx.lineWidth = Math.max(1, bo.w * 0.45);
            ctx.beginPath();
            ctx.moveTo(fp0[0], fp0[1]);
            ctx.lineTo(fp0[0] + Math.cos(fang) * flen * 0.6 + rand(-6, 6),
              fp0[1] + Math.sin(fang) * flen * 0.6 + rand(-6, 6));
            ctx.lineTo(fp0[0] + Math.cos(fang) * flen, fp0[1] + Math.sin(fang) * flen);
            ctx.stroke();
          }
        }
      }
      if (sparks.length) {
        ctx.globalCompositeOperation = 'lighter';
        for (var j = 0; j < sparks.length; j++) {
          var sp = sparks[j];
          var k2 = 1 - sp.a / sp.ttl;
          if (k2 <= 0) continue;
          var rr2 = sp.r * (0.35 + 0.65 * k2);
          // 两层：外面一层虚光晕、里面一层实心，单个火花在手机上也看得见
          ctx.fillStyle = sp.col + (0.22 * k2).toFixed(2) + ')';
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, rr2 * 2.3, 0, TAU);
          ctx.fill();
          ctx.fillStyle = sp.col + (0.92 * k2).toFixed(2) + ')';
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, rr2 * 1.15, 0, TAU);
          ctx.fill();
        }
        ctx.globalCompositeOperation = 'source-over';
      }
    }

    /* ------------------------------------------------------------------ *
     * 陨火火球：地面准心 + 拖着火尾砸下来的一颗
     * ------------------------------------------------------------------ */
    function renderMeteors() {
      if (!meteors.length) return;
      ctx.save();
      for (var i = 0; i < meteors.length; i++) {
        var m = meteors[i];
        var p = clamp(m.t / m.dur, 0, 1);
        // 地面准心：外圈固定 = 杀伤半径，内圈从外往里收 = 还剩多久
        ctx.strokeStyle = 'rgba(255,150,80,' + (0.30 + 0.35 * p).toFixed(2) + ')';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(m.x, m.y, m.r, m.r * 0.62, 0, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255,220,160,' + (0.55 * p + 0.2).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(m.x, m.y, m.r * (1 - p * 0.9), m.r * 0.62 * (1 - p * 0.9), 0, 0, TAU);
        ctx.stroke();

        // 火球本体：从上方 h 处落到落点，越接近越快（加速下落）
        var fall = p * p * 0.55 + p * 0.45;
        var fy = m.y - (1 - fall) * (m.h + 260);
        var fx = m.x + Math.sin(p * 6 + m.sway * 8) * 26 * (1 - fall);
        var rad = 26 + 12 * p;
        // 尾焰：从火球往上拖一条渐隐的火柱
        for (var t2 = 1; t2 <= 6; t2++) {
          var tt = t2 / 6;
          var tx2 = fx + Math.sin(p * 6 + m.sway * 8 + tt * 2) * 12;
          var ty2 = fy - tt * 190;
          var ta = (1 - tt) * 0.5;
          ctx.fillStyle = 'rgba(255,' + Math.round(120 + 90 * (1 - tt)) + ',60,' + ta.toFixed(2) + ')';
          ctx.beginPath();
          ctx.arc(tx2, ty2, rad * (1 - tt * 0.75), 0, TAU);
          ctx.fill();
        }
        ctx.globalCompositeOperation = 'lighter';
        drawGlow(glowOrange, fx, fy, rad * 3.4, 0.85);
        drawGlow(glowWhite, fx, fy, rad * 1.5, 0.5);
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = 'rgba(255,244,220,0.96)';
        ctx.beginPath();
        ctx.arc(fx, fy, rad * 0.55, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,190,110,0.9)';
        ctx.beginPath();
        ctx.arc(fx, fy, rad * 0.85, 0, TAU);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,250,235,1)';
        ctx.beginPath();
        ctx.arc(fx, fy, rad * 0.42, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    function renderParticles() {
      var pa = particles.active;
      for (var i = 0; i < pa.length; i++) {
        var p = pa[i];
        var k = 1 - p.life / p.ttl;
        var spr = p.color === 0 ? glowCyan : (p.color === 1 ? glowOrange : glowGreen);
        drawGlow(spr, p.x, p.y, p.r * 2.2, 0.55 * k);
        ctx.fillStyle = p.color === 1 ? 'rgba(255,210,160,' + k + ')'
          : (p.color === 2 ? 'rgba(190,255,205,' + k + ')' : 'rgba(190,255,245,' + k + ')');
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 0.55, 0, TAU);
        ctx.fill();
      }
      var ra = rings.active;
      for (var j = 0; j < ra.length; j++) {
        var r = ra[j];
        var kk = 1 - r.life / r.ttl;
        // 颜色 0 青 / 1 橙 / 2 绿 / 3 冷蓝 / 4 紫粉：流派各有专属色，不能全挤在青橙两色里
        ctx.strokeStyle = r.color === 0
          ? 'rgba(150,255,235,' + (kk * 0.55) + ')'
          : (r.color === 2
            ? 'rgba(160,245,130,' + (kk * 0.60) + ')'
            : (r.color === 3
              ? 'rgba(140,212,255,' + (kk * 0.66) + ')'
              : (r.color === 4
                ? 'rgba(198,150,255,' + (kk * 0.66) + ')'
                : 'rgba(255,180,110,' + (kk * 0.55) + ')')));
        ctx.lineWidth = 2.2 + kk * 3.2;
        ctx.beginPath();
        ctx.arc(r.x, r.y, r.r, 0, TAU);
        ctx.stroke();
      }
    }

    function renderOrbs() {
      var oa = orbs.active;
      for (var i = 0; i < oa.length; i++) {
        var o = oa[i];
        // 快要消失的先闪两下，提示玩家去吸
        var fade = o.t > o.ttl - 1.2 ? (0.5 + 0.5 * Math.sin(o.t * 26)) : 1;
        drawGlow(glowCyan, o.x, o.y, o.r * (4.2 + o.mag * 3.2), (0.62 + o.mag * 0.38) * fade);
        ctx.fillStyle = 'rgba(228,255,250,' + (fade) + ')';
        ctx.beginPath();
        ctx.arc(o.x, o.y, o.r * 0.8, 0, TAU);
        ctx.fill();
        if (o.mag > 0.25) {
          // 被吸的时候拉一条小尾巴
          ctx.strokeStyle = 'rgba(150,255,240,' + (0.4 * o.mag) + ')';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(o.x, o.y);
          ctx.lineTo(o.x - o.vx * 0.022, o.y - o.vy * 0.022);
          ctx.stroke();
        }
      }
    }

    function renderPops() {
      var poa = pops.active;
      if (!poa.length) return;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (var i = 0; i < poa.length; i++) {
        var p = poa[i];
        var k = 1 - p.t / p.ttl;
        var a = clamp(k * 1.8, 0, 1);
        // 前半段还在放大，后半段缩回去，读起来更弹
        var sc = 1 + (1 - k) * 0.26;
        var col = p.col === 1 ? '255,225,150' : (p.col === 2 ? '170,255,200' : '230,255,252');
        ctx.save();
        ctx.globalAlpha = a;
        ctx.translate(p.x, p.y);
        ctx.scale(sc, sc);
        // 世界坐标经 BZ 缩小投影，飘字再补一档，屏幕上保持醒目的打击数字（不至于顶满屏）
        ctx.font = 'bold ' + Math.round(p.sz * 1.18) + 'px sans-serif';
        // 先描一圈深色再填亮色，深色背景上才读得清
        ctx.fillStyle = 'rgba(2,14,16,0.9)';
        ctx.fillText(p.txt, 3, 3);
        if (p.col === 1) {
          // 金色（暴击 / 过载）：外面再垫一层虚光
          ctx.fillStyle = 'rgba(255,196,96,0.35)';
          ctx.fillText(p.txt, 0, 0);
        }
        ctx.fillStyle = 'rgba(' + col + ',0.99)';
        ctx.fillText(p.txt, 0, 0);
        ctx.restore();
      }
    }

    // 连杀：屏幕上方的计数，越大连得越夸张
    function renderCombo() {
      if (combo < 3 || comboT <= 0 || state !== 'playing') return;
      var fadeIn = clamp((1.8 - comboT) / 0.1, 0, 1);
      var fadeOut = clamp(comboT / 0.18, 0, 1);
      var a = Math.min(fadeIn, fadeOut);
      var pop = (1 + (1 - fadeIn) * 0.4) * (1 + comboPulse * 0.45);
      // 世界坐标经 BZ 缩小投影：连杀字补回 1.35 倍，屏幕上大小适中不占满屏
      var ck = 1.35;
      var big = (34 + Math.min(24, combo * 1.1)) * ck;
      ctx.save();
      ctx.globalAlpha = a;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.translate(W / 2, H * 0.38);
      ctx.scale(pop, pop);
      // 先描一圈深色，压在满屏敌人上也读得清
      ctx.lineWidth = 6 * ck;
      ctx.strokeStyle = 'rgba(2,12,14,0.85)';
      ctx.font = 'bold ' + big + 'px sans-serif';
      ctx.strokeText('x' + combo, 0, 0);
      ctx.shadowColor = 'rgba(255,190,110,0.95)';
      ctx.shadowBlur = 26 * ck;
      ctx.fillStyle = 'rgba(255,240,205,1)';
      ctx.fillText('x' + combo, 0, 0);
      ctx.shadowBlur = 10 * ck;
      ctx.font = 'bold ' + (26 * ck) + 'px sans-serif';
      ctx.lineWidth = 4 * ck;
      ctx.strokeText('连杀', 0, big * 0.78);
      ctx.fillStyle = 'rgba(255,214,150,0.95)';
      ctx.fillText('连杀', 0, big * 0.78);
      ctx.restore();
    }

    /* ---------------- 玩家周围的常驻效果：引力场 / 环绕光刃 / 激光 ---------------- */
    // 僚机炮台：机身旁边的小菱形 + 光晕 + 一根连着主机的细线，
    // 弹种颜色一眼能分清（冷蓝=减速、橙=燃烧、玫红=破甲）
    // 机体特性的世界层特效：裂口 / 猎食标记 / 潮汐环 / 吞噬红晕
    function renderTraitFx() {
      var t = time;

      // 深渊裂口：三层旋转弧 + 中心黑洞
      for (var i = 0; i < rifts.length; i++) {
        var rf = rifts[i];
        var ra2 = Math.min(1, rf.t / 0.6);
        ctx.save();
        ctx.globalAlpha = ra2;
        ctx.globalCompositeOperation = 'lighter';
        for (var k = 0; k < 3; k++) {
          var rr2 = rf.r * (0.42 + k * 0.24) * (1 + Math.sin(t * 3 + k) * 0.05);
          ctx.strokeStyle = 'rgba(160,120,255,' + (0.52 - k * 0.11).toFixed(2) + ')';
          ctx.lineWidth = 4.4 - k * 0.8;
          ctx.beginPath();
          ctx.arc(rf.x, rf.y, rr2, rf.spin + k * 2.1, rf.spin + k * 2.1 + 3.4);
          ctx.stroke();
        }
        drawGlow(glowPurple, rf.x, rf.y, rf.r * 0.6, 0.18);
        // 中心的那颗核：让人一眼看出「这是个洞，不是一道环」
        ctx.fillStyle = 'rgba(228,210,255,' + (0.75 * ra2).toFixed(2) + ')';
        ctx.beginPath();
        ctx.arc(rf.x, rf.y, 11 + Math.sin(t * 7) * 2, 0, TAU);
        ctx.fill();
        ctx.restore();
      }

      // 猎食标记：敌人身上三片旋转的红色三角
      var ea3 = enemies.active;
      for (var j = 0; j < ea3.length; j++) {
        var en3 = ea3[j];
        if (!en3._active || !en3.huntMark) continue;
        ctx.save();
        ctx.translate(en3.x, en3.y);
        ctx.rotate(t * 2);
        ctx.strokeStyle = 'rgba(255,125,105,0.85)';
        ctx.lineWidth = 2.6;
        for (var s3 = 0; s3 < 3; s3++) {
          var sa3 = s3 * TAU / 3;
          var px3 = Math.cos(sa3) * (en3.r + 15), py3 = Math.sin(sa3) * (en3.r + 15);
          ctx.beginPath();
          ctx.moveTo(px3 - 7, py3 - 5);
          ctx.lineTo(px3 + 7, py3 - 5);
          ctx.lineTo(px3, py3 + 7);
          ctx.closePath();
          ctx.stroke();
        }
        ctx.restore();
      }

      // 深潜者：机体下方一圈随蓄力变亮的潮汐环
      if (shipTrait === 't_deep' && tideMul > 1.02) {
        var tw = Math.min(1, (tideMul - 1) / 0.25);
        ctx.strokeStyle = 'rgba(120,255,225,' + (0.12 + 0.42 * tw).toFixed(2) + ')';
        ctx.lineWidth = 2 + tw * 2.2;
        ctx.beginPath();
        ctx.ellipse(player.x, player.y + 46, 62 + tw * 14, 20 + tw * 5, 0, 0, TAU);
        ctx.stroke();
        // 蓄满以后三个光点绕着机体跑：潮水在涨，看得见
        if (tw > 0.5) {
          for (var tk = 0; tk < 3; tk++) {
            var ta2 = t * 2.2 + tk * TAU / 3;
            drawGlow(glowCyan, player.x + Math.cos(ta2) * 68, player.y + 46 + Math.sin(ta2) * 18, 15, 0.34 * tw);
          }
        }
      }

      // 灯鲸：机头上方那颗诱饵灯的吸弹光场
      if (shipTrait === 't_lamp') {
        var ly2 = player.y - 104;
        var pulse = 0.5 + 0.5 * Math.sin(t * 4);
        ctx.strokeStyle = 'rgba(255,222,150,' + (0.14 + 0.12 * pulse).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(player.x, ly2, 118 + pulse * 8, 0, TAU);
        ctx.stroke();
        drawGlow(glowOrange, player.x, ly2, 26 + pulse * 5, 0.22 + 0.14 * pulse);
      }

      // 巨口：吞噬累积越多，机体越红
      if (shipTrait === 't_maw' && mawMul > 1.01) {
        var mw = Math.min(1, (mawMul - 1) / 0.5);
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = 'rgba(255,90,140,' + (0.10 + mw * 0.16).toFixed(2) + ')';
        ctx.beginPath();
        ctx.ellipse(player.x, player.y, 40 + mw * 14, 40 + mw * 14, 0, 0, TAU);
        ctx.fill();
        ctx.restore();
      }
    }

    /* ---------------- 局内终极技按钮 ----------------
     * 右下角常驻一个圆按钮：外环是充能进度，满了会一直跳动等你点。
     * 加它不是为了「多一个控件」，是为了让玩家能看着数字涨——
     * 看不见进度的大招，等于不存在。
     * ---------------------------------------------------------- */
    function renderUltButton() {
      var need = ultNeedNow();
      var pr2 = clamp(ultCharge / need, 0, 1);
      var bx2 = W * 0.90, by2 = H - 86, rr2 = 46;
      var flash = Math.max(0, ultBtnFlash) / 0.55;
      // 只有真满了才算「可释放」：以前 95% 就显示 READY 还自动放，
      // 现在要玩家亲手点，只有 100% 才告诉他「可以点了」
      var ready2 = pr2 >= 0.995;

      ctx.save();
      // 横屏把整个按钮围绕圆心缩到 0.72 倍（点击中心不变，命中范围见 ultBtnRect）
      ctx.translate(bx2, by2); ctx.scale(0.72, 0.72); ctx.translate(-bx2, -by2);
      // 充满后整体一下一下地跳，静止画面里的动态提示最直接
      if (ready2) {
        var beat = 1 + 0.062 * Math.sin(time * 9);
        ctx.translate(bx2, by2);
        ctx.scale(beat, beat);
        ctx.translate(-bx2, -by2);
      }
      ctx.fillStyle = 'rgba(6,20,26,0.55)';
      ctx.beginPath();
      ctx.arc(bx2, by2, rr2 + 10, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = ready2 ? 'rgba(255,232,160,' + (0.65 + 0.35 * Math.sin(time * 14)) + ')' : 'rgba(110,180,195,0.38)';
      ctx.lineWidth = ready2 ? 3 : 2;
      ctx.beginPath();
      ctx.arc(bx2, by2, rr2 + 10, 0, TAU);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(50,78,88,0.6)';
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.arc(bx2, by2, rr2, 0, TAU);
      ctx.stroke();
      if (pr2 > 0.002) {
        ctx.strokeStyle = ready2 ? 'rgba(255,226,150,0.98)' : 'rgba(110,240,235,0.9)';
        ctx.lineWidth = 9;
        ctx.beginPath();
        ctx.arc(bx2, by2, rr2, -Math.PI / 2, -Math.PI / 2 + TAU * pr2);
        ctx.stroke();
      }

      var gg = ctx.createRadialGradient(bx2, by2 - 14, 5, bx2, by2, rr2 - 4);
      gg.addColorStop(0, ready2 ? 'rgba(96,84,40,0.8)' : 'rgba(24,60,70,0.78)');
      gg.addColorStop(1, 'rgba(5,16,22,0.9)');
      ctx.fillStyle = gg;
      ctx.beginPath();
      ctx.arc(bx2, by2, rr2 - 5, 0, TAU);
      ctx.fill();

      ctx.strokeStyle = ready2 ? 'rgba(255,240,185,0.98)' : 'rgba(150,235,235,0.9)';
      ctx.lineWidth = 3;
      var qq;
      if (ultType === 0) {
        for (qq = 0; qq < 3; qq++) {
          ctx.beginPath();
          // 三环整体上移一点：充满时下方要写「点击释放」，原来最外环会压到字
          ctx.arc(bx2, by2 - 10, 8 + qq * 9, 0, TAU);
          ctx.stroke();
        }
      } else if (ultType === 1) {
        for (qq = -1; qq <= 1; qq++) {
          ctx.beginPath();
          ctx.moveTo(bx2 + qq * 15 - 6, by2 - 24);
          ctx.lineTo(bx2 + qq * 15 + 6, by2 - 2);
          ctx.lineTo(bx2 + qq * 15 - 4, by2 + 18);
          ctx.stroke();
        }
      } else {
        for (qq = 0; qq < 3; qq++) {
          var qa = -Math.PI / 2 + qq * TAU / 3;
          ctx.beginPath();
          ctx.arc(bx2 + Math.cos(qa) * 19, by2 - 2 + Math.sin(qa) * 17, 7, 0, TAU);
          ctx.stroke();
        }
      }

      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = ready2 ? 'rgba(255,246,205,1)' : 'rgba(215,248,248,0.95)';
      ctx.font = 'bold 17px sans-serif';
      ctx.fillText(ready2 ? '点击释放' : Math.round(pr2 * 100) + '%', bx2, by2 + 22);
      ctx.fillStyle = ready2 ? 'rgba(255,232,168,0.98)' : 'rgba(175,222,228,0.92)';
      ctx.font = 'bold 15px sans-serif';
      ctx.fillText(frenzyT > 0 ? '狂潮 ' + frenzyT.toFixed(1) + 's'
        : (lureT > 0 ? '鱼群 ' + lureT.toFixed(1) + 's' : ULT[ultType].name),
        bx2, by2 + rr2 + 18);

      // 充满后持续向外扩散的光圈：跳动的补充，让人不会漏看
      if (ready2) {
        var rp2 = (time * 1.15) % 1;
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = 'rgba(255,236,170,' + (0.55 * (1 - rp2)).toFixed(2) + ')';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(bx2, by2, rr2 + 12 + rp2 * 46, 0, TAU);
        ctx.stroke();
        ctx.globalCompositeOperation = 'source-over';
      }

      if (flash > 0) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.strokeStyle = 'rgba(255,236,170,' + (flash * 0.8).toFixed(2) + ')';
        ctx.lineWidth = 4 + flash * 11;
        ctx.beginPath();
        ctx.arc(bx2, by2, rr2 + 12 + (1 - flash) * 72, 0, TAU);
        ctx.stroke();
      }
      ctx.restore();
    }

    function renderWings() {
      for (var i = 0; i < 3; i++) {
        if (!wingLv[i]) continue;
        var wt = WING_TYPES[i];
        var wl = wingLv[i];
        var p = wingPos[i];
        var pulse = 0.55 + 0.45 * Math.sin(time * 6 + i * 2.1);

        // 3 级是这台炮台的终极形态：外面再套一圈旋转的刻度环，一眼看出练满了
        if (wl >= 3) {
          ctx.strokeStyle = wt.col + (0.55 + 0.3 * Math.sin(time * 5 + i)).toFixed(2) + ')';
          ctx.lineWidth = 2;
          ctx.beginPath();
          for (var gi3 = 0; gi3 < 3; gi3++) {
            var ga3 = time * 2.2 + i + gi3 * TAU / 3;
            var gx3 = p.x + Math.cos(ga3) * 26;
            var gy3 = p.y + Math.sin(ga3) * 26;
            if (gi3 === 0) ctx.moveTo(gx3, gy3); else ctx.lineTo(gx3, gy3);
          }
          ctx.closePath();
          ctx.stroke();
        }

        // 与主机的连线
        ctx.strokeStyle = wt.col + '0.20)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(player.x, player.y);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();

        // 光晕
        var wg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 46);
        wg.addColorStop(0, wt.col + (0.46 * pulse).toFixed(3) + ')');
        wg.addColorStop(1, wt.col + '0)');
        ctx.fillStyle = wg;
        ctx.beginPath(); ctx.arc(p.x, p.y, 46, 0, TAU); ctx.fill();

        // 机体
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.beginPath();
        ctx.moveTo(0, -17); ctx.lineTo(13, 0); ctx.lineTo(0, 17); ctx.lineTo(-13, 0);
        ctx.closePath();
        ctx.fillStyle = 'rgba(8,24,30,0.92)';
        ctx.fill();
        ctx.strokeStyle = wt.col + '0.95)';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath(); ctx.arc(0, 0, 4.6, 0, TAU);
        ctx.fillStyle = wt.col + '1)';
        ctx.fill();
        ctx.restore();
      }
    }

    // 技能纹章（常驻）：每条流派在机身上挂一个看得见的标记，等级越高越明显
    function renderSkillMarks() {
      var p = player, t = time;

      // 电弧：机体外一圈抖动的锯齿电环
      if (lv.arc > 0) {
        var na = Math.min(3, lv.arc);
        for (var i = 0; i < na; i++) {
          var a0 = t * 2.4 + i * TAU / na;
          ctx.beginPath();
          for (var s = 0; s <= 8; s++) {
            var aa = a0 + s * 0.19;
            var rr = 84 + ((s * 7 + i * 13 + Math.floor(t * 20)) % 5) * 3 - 6;
            var xx = p.x + Math.cos(aa) * rr, yy = p.y + Math.sin(aa) * rr * 0.78;
            if (s === 0) ctx.moveTo(xx, yy); else ctx.lineTo(xx, yy);
          }
          ctx.strokeStyle = 'rgba(120,190,255,' + (0.26 + 0.10 * lv.arc).toFixed(2) + ')';
          ctx.lineWidth = 3.2;
          ctx.stroke();
          ctx.strokeStyle = 'rgba(240,252,255,0.72)';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
        // 环上挂 4 个放电节点：一小截闪电从节点往内跳，电系静下来也在噼啪
        for (var ap = 0; ap < 4; ap++) {
          var apa = t * 3.1 + ap * TAU / 4;
          var apx = p.x + Math.cos(apa) * 84, apy = p.y + Math.sin(apa) * 66;
          drawGlow(glowWhite, apx, apy, 22, 0.42);
          ctx.strokeStyle = 'rgba(200,232,255,0.78)';
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.moveTo(apx, apy);
          ctx.lineTo(apx - Math.cos(apa) * 22 + Math.sin(t * 26 + ap) * 7, apy - Math.sin(apa) * 18);
          ctx.lineTo(apx - Math.cos(apa) * 44, apy - Math.sin(apa) * 36);
          ctx.stroke();
        }
      }

      // 低温：机体下方缓慢飘落的六角冰晶
      if (lv.frost > 0) {
        var nf = Math.min(4, 2 + lv.frost);
        for (var fi2 = 0; fi2 < nf; fi2++) {
          var ph = (t * 0.8 + fi2 * 0.55) % 1;
          var fx = p.x + (fi2 % 2 ? 1 : -1) * (34 + (fi2 * 17) % 40);
          var fy = p.y + 26 + ph * 96;
          var fa = 0.75 * (1 - ph);
          ctx.fillStyle = 'rgba(190,240,255,' + fa.toFixed(2) + ')';
          ctx.beginPath();
          for (var v6 = 0; v6 < 6; v6++) {
            var va = v6 * TAU / 6 + t * 0.6;
            var vx = fx + Math.cos(va) * 5, vy = fy + Math.sin(va) * 8;
            if (v6 === 0) ctx.moveTo(vx, vy); else ctx.lineTo(vx, vy);
          }
          ctx.closePath();
          ctx.fill();
          drawGlow(glowFrost, fx, fy, 26, 0.28 * (1 - ph));
        }
      }

      // 灼烧：机体周围不断升起的余烬 + 脚下一圈跳动的火光
      if (lv.flame > 0) {
        var nl = 3 + lv.flame;
        for (var li3 = 0; li3 < nl; li3++) {
          var pl = (t * 0.75 + li3 * 0.62) % 1;
          var lx3 = p.x - 46 + (li3 * 92 / nl) + Math.sin(t * 3 + li3) * 9;
          var ly3 = p.y + 34 - pl * 116;
          drawGlow(glowEmber, lx3, ly3, 17, 0.52 * (1 - pl));
          // 余烬核心：一颗往下掉的小火点，比纯光晕更像「火」
          ctx.fillStyle = 'rgba(255,' + Math.round(200 - pl * 90) + ',120,' + (0.85 * (1 - pl)).toFixed(2) + ')';
          ctx.beginPath();
          ctx.ellipse(lx3, ly3, 3.2 * (1 - pl) + 1.2, 6.2 * (1 - pl) + 1.6, 0, 0, TAU);
          ctx.fill();
        }
        var fyr = 74 + Math.sin(t * 7) * 6;
        ctx.strokeStyle = 'rgba(255,150,70,0.42)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(p.x, p.y + 30, fyr, fyr * 0.42, 0, 0, TAU);
        ctx.stroke();
      }

      // 腐蚀：脚下一圈绿色的毒雾椭圆
      if (lv.venom > 0) {
        var rv = 86 + Math.sin(t * 2) * 5;
        // 三层同心椭圆，越外越淡：从「一条看不清的线」变成一团雾
        for (var vi2 = 0; vi2 < 3; vi2++) {
          var rv2 = rv * (1 + vi2 * 0.34);
          var va2 = 0.34 + 0.06 * lv.venom - vi2 * 0.09;
          if (va2 <= 0.02) continue;
          ctx.strokeStyle = 'rgba(185,240,110,' + va2.toFixed(2) + ')';
          ctx.lineWidth = vi2 === 0 ? 3 : 2;
          ctx.beginPath();
          ctx.ellipse(p.x, p.y + 28 + vi2 * 7, rv2, rv2 * 0.4, 0, 0, TAU);
          ctx.stroke();
        }
        // 往上飘的毒雾团：让「腐蚀」这层始终在动
        for (var vi3 = 0; vi3 < 3; vi3++) {
          var pv2 = (t * 0.5 + vi3 * 0.34) % 1;
          drawGlow(glowToxic, p.x - 42 + vi3 * 42, p.y + 26 - pv2 * 96, 15 + pv2 * 22, 0.32 * (1 - pv2));
        }
      }

      // 追踪：三枚小准星绕着机体转（准星要亮，不然和背景杂点混在一起）
      if (lv.seek > 0) {
        var ns = Math.min(3, lv.seek);
        for (var si3 = 0; si3 < ns; si3++) {
          var sa3 = -t * 1.6 + si3 * TAU / ns;
          var sxp = p.x + Math.cos(sa3) * 108, syp = p.y + Math.sin(sa3) * 68;
          drawGlow(glowGreen, sxp, syp, 24, 0.30);
          ctx.strokeStyle = 'rgba(200,255,180,0.80)';
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(sxp, syp, 9, 0, TAU);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(sxp - 14, syp); ctx.lineTo(sxp - 6, syp);
          ctx.moveTo(sxp + 6, syp); ctx.lineTo(sxp + 14, syp);
          ctx.moveTo(sxp, syp - 14); ctx.lineTo(sxp, syp - 6);
          ctx.moveTo(sxp, syp + 6); ctx.lineTo(sxp, syp + 14);
          ctx.stroke();
          ctx.fillStyle = 'rgba(220,255,200,0.55)';
          ctx.beginPath();
          ctx.arc(sxp, syp, 1.8, 0, TAU);
          ctx.fill();
        }
      }

      // 吞噬：机头前方一张开合的黑紫吸口，里面三层正在往里旋的弧
      // 原来只有一条 0.13 透明度的粉弧，等于没有特效
      if (lv.devour > 0) {
        var rd = 30 + lv.devour * 6 + Math.sin(t * 6) * 4;
        var dcy = p.y - 96;
        drawGlow(glowVoid, p.x, dcy, rd * 2.6, 0.34 + 0.04 * lv.devour);
        // 三层向内旋的弧：越靠里转得越快，像真的在往里吸
        for (var dv2 = 0; dv2 < 3; dv2++) {
          var drr = rd * (1 + dv2 * 0.5);
          var dph = t * (3.4 - dv2 * 0.7) + dv2 * 1.7;
          ctx.strokeStyle = 'rgba(210,150,255,' + (0.62 - dv2 * 0.14).toFixed(2) + ')';
          ctx.lineWidth = 3.4 - dv2 * 0.6;
          ctx.beginPath();
          ctx.arc(p.x, dcy, drr, dph, dph + 1.5);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(p.x, dcy, drr, dph + Math.PI, dph + Math.PI + 1.5);
          ctx.stroke();
        }
        // 中心那个「口」：一个会呼吸的黑核 + 高光边
        ctx.fillStyle = 'rgba(48,10,74,0.72)';
        ctx.beginPath();
        ctx.arc(p.x, dcy, rd * 0.54, 0, TAU);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,180,255,' + (0.55 + 0.25 * Math.sin(t * 6)).toFixed(2) + ')';
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(p.x, dcy, rd * 0.54, 0, TAU);
        ctx.stroke();
      }

      // 迟滞：一圈缓慢倒转的时钟刻度（发亮 + 内外双圈，一眼认出「时间系」）
      if (lv.stasis > 0) {
        var stEl = stasisT > 0 ? 1 : 0;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(-t * 0.5);
        ctx.strokeStyle = 'rgba(200,240,255,' + (0.55 + 0.35 * stEl).toFixed(2) + ')';
        ctx.lineWidth = 2.6 + 1.6 * stEl;
        for (var kk2 = 0; kk2 < 12; kk2++) {
          var ka = kk2 * TAU / 12;
          ctx.beginPath();
          ctx.moveTo(Math.cos(ka) * 106, Math.sin(ka) * 80);
          ctx.lineTo(Math.cos(ka) * (106 + 10 * lv.stasis), Math.sin(ka) * (80 + 9 * lv.stasis));
          ctx.stroke();
        }
        // 外圈：慢转的细圆，让刻度看起来是「表盘」而不是散落的短线
        ctx.strokeStyle = 'rgba(190,235,255,0.34)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.ellipse(0, 0, 118, 90, 0, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }

      // 光爆：机体四角各挂一颗小星芒（加光晕，不然只有四条细线）
      if (lv.burst > 0) {
        for (var kb = 0; kb < 4; kb++) {
          var ba = Math.PI / 4 + kb * TAU / 4;
          var bx2 = p.x + Math.cos(ba) * 72, by2 = p.y + Math.sin(ba) * 54;
          var bs = 7 + lv.burst * 2 + Math.sin(t * 5 + kb) * 1.5;
          drawGlow(glowOrange, bx2, by2, bs * 4.2, 0.32);
          ctx.strokeStyle = 'rgba(255,215,150,0.78)';
          ctx.lineWidth = 2.4;
          ctx.beginPath();
          ctx.moveTo(bx2 - bs, by2); ctx.lineTo(bx2 + bs, by2);
          ctx.moveTo(bx2, by2 - bs); ctx.lineTo(bx2, by2 + bs);
          ctx.stroke();
          ctx.fillStyle = 'rgba(255,248,225,0.85)';
          ctx.beginPath();
          ctx.arc(bx2, by2, 2.2, 0, TAU);
          ctx.fill();
        }
      }

      // 满级（Lv5）的流派：机体外不断扩开的专属色能量环，质变要一眼看得出
      var maxOrder = ['shard', 'arc', 'frost', 'flame', 'venom', 'seek', 'laser', 'burst', 'devour', 'stasis', 'orbit', 'gravity'];
      var maxCols = [
        'rgba(80,245,205,', 'rgba(130,200,255,', 'rgba(160,225,255,', 'rgba(255,145,90,)',
        'rgba(150,240,140,', 'rgba(190,255,170,', 'rgba(255,120,160,', 'rgba(255,205,140,',
        'rgba(255,150,200,', 'rgba(200,240,255,', 'rgba(232,210,255,', 'rgba(150,170,255,'
      ];
      // 上面两行有一处手写错的括号，这里统一修正常量
      maxCols[3] = 'rgba(255,145,90,';
      var mi = 0;
      for (var mk = 0; mk < maxOrder.length; mk++) {
        if ((lv[maxOrder[mk]] || 0) < MAX_LV) continue;
        var mcol = maxCols[mk];
        var mph = (t * 1.5 + mi * 1.15) % 1;
        var mr = 92 + mph * 62;
        ctx.strokeStyle = mcol + (0.55 * (1 - mph)).toFixed(2) + ')';
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, mr, 0, TAU);
        ctx.stroke();
        mi++;
      }
    }

    function renderPlayerAuras() {
      // 玩家的「技能纹章」先画：这局拿了哪些流派，机身周围一直挂着标记
      renderSkillMarks();      // 灯笼鱼群：三只发光小鱼绕机转，咬到敌人会闪一下
      if (lureT > 0) {
        for (var li2 = 0; li2 < 3; li2++) {
          var la2 = time * 2.4 + li2 * TAU / 3;
          var lx2 = player.x + Math.cos(la2) * 118;
          var ly2 = player.y + Math.sin(la2) * 118;
          var lfade = Math.min(1, lureT / 2);
          // 尾迹：一串渐隐的小点，朝运动反方向
          for (var lt2 = 1; lt2 <= 3; lt2++) {
            var ta2 = la2 - lt2 * 0.18;
            drawGlow(glowGreen, player.x + Math.cos(ta2) * 118, player.y + Math.sin(ta2) * 118,
              22 - lt2 * 5, (0.30 - lt2 * 0.07) * lfade);
          }
          drawGlow(glowOrange, lx2, ly2, 40, 0.75 * lfade);
          ctx.fillStyle = 'rgba(255,225,170,' + (0.85 * lfade) + ')';
          ctx.beginPath();
          ctx.arc(lx2, ly2, 9, 0, TAU);
          ctx.fill();
          ctx.fillStyle = 'rgba(255,255,235,' + lfade + ')';
          ctx.beginPath();
          ctx.arc(lx2 - 2, ly2 - 2, 3.5, 0, TAU);
          ctx.fill();
        }
      }

      // 引力场：画在机体正上方的聚怪点，而不是画在玩家身上
      // 原来只是一圈 0.26 透明度的细线，远看等于没有；现在做成「一个真的黑洞」
      if (gravityPull > 0) {
        var gcy2 = player.y - 300;
        var gpr = gravityPull;
        var gp = 1 + 0.04 * Math.sin(time * 3.2);
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.30;
        ctx.drawImage(glowVoid, player.x - gpr * 1.2, gcy2 - gpr * 1.2, gpr * 2.4, gpr * 2.4);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = 'source-over';
        // 四条向内旋的吸力螺旋：一眼能看出「东西是往里被卷走的」
        ctx.strokeStyle = 'rgba(185,155,255,0.62)';
        ctx.lineWidth = 2.6;
        for (var gi3 = 0; gi3 < 4; gi3++) {
          var spA = time * 1.6 + gi3 * TAU / 4;
          ctx.beginPath();
          for (var spS = 0; spS <= 16; spS++) {
            var sk2 = spS / 16;
            var sr2 = gpr * (1 - sk2 * 0.92) * gp;
            var sa2 = spA + sk2 * 2.2;
            var sx2 = player.x + Math.cos(sa2) * sr2;
            var sy2 = gcy2 + Math.sin(sa2) * sr2 * 0.92;
            if (spS === 0) ctx.moveTo(sx2, sy2); else ctx.lineTo(sx2, sy2);
          }
          ctx.stroke();
        }
        // 边界圈：两圈，外圈亮、内圈淡
        ctx.strokeStyle = 'rgba(170,140,255,' + (0.55 + 0.18 * Math.sin(time * 2)).toFixed(2) + ')';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.ellipse(player.x, gcy2, gpr * gp, gpr * gp * 0.92, 0, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(150,120,255,0.25)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(player.x, gcy2, gpr * gp * 0.62, gpr * gp * 0.57, 0, 0, TAU);
        ctx.stroke();
        // 中心：压暗的黑核 + 一点白亮心，像真的在塌缩
        // 5 级不能压太实：怪被钉在核上，玩家得看得见里面那团被卷住的影子
        var coreA5 = lv.gravity >= 5 ? 0.34 : 0.62;
        ctx.fillStyle = 'rgba(10,2,26,' + coreA5 + ')';
        ctx.beginPath();
        ctx.arc(player.x, gcy2, gpr * (lv.gravity >= 5 ? 0.16 : 0.20) * gp, 0, TAU);
        ctx.fill();
        drawGlow(glowWhite, player.x, gcy2, gpr * 0.42, lv.gravity >= 5 ? (0.34 + 0.18 * Math.sin(time * 4)) : (0.55 + 0.25 * Math.sin(time * 4)));
        // 从场中心往下拉一条虚线，提示「怪会被聚到上面这圈里」
        // setLineDash 不是所有环境都有（测试桩就没有），缺了就退化成实线，不能崩
        if (ctx.setLineDash) ctx.setLineDash([10, 14]);
        ctx.strokeStyle = 'rgba(170,140,255,0.34)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(player.x, gcy2 + gpr * gp);
        ctx.lineTo(player.x, player.y - 40);
        ctx.stroke();
        if (ctx.setLineDash) ctx.setLineDash([]);
        ctx.restore();
      }

      // 环绕光刃：片数随等级长（3 级 6 / 4 级 8 / 5 级 10），刃本身和战机一个量级才砍得到人
      if (lv.orbit > 0) {
        var bcnt = orbitBladeCount(lv.orbit);
        var blScR = 1 + (lv.orbit - 1) * 0.07;
        var brr = (hasFuse('fu_gravityblade') ? 150 : 112) + (lv.orbit - 1) * 5;
        var bcy = hasFuse('fu_gravityblade') ? player.y - 300 : player.y;
        // 旋转拖影：四段渐隐的弧，让「一直在转」这件事看得出来
        ctx.strokeStyle = 'rgba(196,172,255,0.30)';
        ctx.lineWidth = 6;
        for (var ts2 = 0; ts2 < 4; ts2++) {
          var tb = orbitA + ts2 * TAU / 4;
          ctx.beginPath();
          ctx.ellipse(player.x, bcy, brr, brr, 0, tb, tb + 0.72);
          ctx.stroke();
        }
        for (var bi3 = 0; bi3 < bcnt; bi3++) {
          var a3 = orbitA + (TAU / bcnt) * bi3;
          var bxp = player.x + Math.cos(a3) * brr;
          var byp = bcy + Math.sin(a3) * brr;
          drawGlow(glowCyan, bxp, byp, 78 * blScR, 0.50);
          ctx.save();
          ctx.translate(bxp, byp);
          ctx.rotate(a3 + Math.PI / 2);
          // 刃：大刀身 = 白亮刃锋 + 淡紫刀腹 + 刃脊高光 + 中心核
          var bL = 58 * blScR, bW = 25 * blScR, bTail = 27 * blScR;
          // 外圈泛光
          ctx.globalCompositeOperation = 'lighter';
          ctx.fillStyle = 'rgba(150,120,255,0.20)';
          ctx.beginPath();
          ctx.moveTo(0, -bL - 10);
          ctx.lineTo(bW + 9, 4 * blScR);
          ctx.lineTo(0, bTail + 10);
          ctx.lineTo(-bW - 9, 4 * blScR);
          ctx.closePath();
          ctx.fill();
          ctx.globalCompositeOperation = 'source-over';
          // 刀身
          var bg3 = ctx.createLinearGradient(0, -bL, 0, bTail);
          bg3.addColorStop(0, 'rgba(248,240,255,0.95)');
          bg3.addColorStop(0.45, 'rgba(190,165,255,0.72)');
          bg3.addColorStop(1, 'rgba(110,80,200,0.45)');
          ctx.fillStyle = bg3;
          ctx.beginPath();
          ctx.moveTo(0, -bL);
          ctx.lineTo(bW, 4 * blScR);
          ctx.lineTo(0, bTail);
          ctx.lineTo(-bW, 4 * blScR);
          ctx.closePath();
          ctx.fill();
          ctx.strokeStyle = 'rgba(246,236,255,0.96)';
          ctx.lineWidth = 3.4;
          ctx.stroke();
          // 刃脊：从刃尖到中心的亮线
          ctx.strokeStyle = 'rgba(255,255,255,0.85)';
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.moveTo(0, -bL * 0.94);
          ctx.lineTo(0, bTail * 0.62);
          ctx.stroke();
          // 横向刃格，让刀身有「结构」而不只是一个菱形
          ctx.strokeStyle = 'rgba(226,208,255,0.55)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(-bW * 0.62, 4 * blScR);
          ctx.lineTo(bW * 0.62, 4 * blScR);
          ctx.stroke();
          // 中心核
          ctx.fillStyle = 'rgba(255,255,255,0.95)';
          ctx.beginPath();
          ctx.arc(0, 4 * blScR, 4.6 * blScR, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
      }

      // 激光：三层描边做光柱，中心最亮；4 级两条，5 级三向
      if (laserFx > 0) {
        var la = laserFx;
        var len2 = 1100;
        var wMul = lv.laser >= 2 ? 1.7 : 1;
        var beamAngs = [laserAng];
        if (lv.laser >= 4) beamAngs.push(laserAng2);
        if (lv.laser >= 5) beamAngs.push(laserAng3);
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        for (var bm = 0; bm < beamAngs.length; bm++) {
          var lxz = player.x + Math.cos(beamAngs[bm]) * len2;
          var lyz = player.y + Math.sin(beamAngs[bm]) * len2;
          var layers = [
            { w: 26 * wMul, c: 'rgba(90,200,255,' + (0.20 * la) + ')' },
            { w: 12 * wMul, c: 'rgba(150,235,255,' + (0.45 * la) + ')' },
            { w: 4 * wMul, c: 'rgba(240,255,255,' + (0.95 * la) + ')' }
          ];
          for (var li = 0; li < layers.length; li++) {
            ctx.strokeStyle = layers[li].c;
            ctx.lineWidth = layers[li].w;
            ctx.beginPath();
            ctx.moveTo(player.x, player.y);
            ctx.lineTo(lxz, lyz);
            ctx.stroke();
          }
        }
        // 起点爆点
        drawGlow(glowWhite, player.x, player.y, 60 * la, 0.7 * la);
        ctx.restore();
      }
    }

    /* ---------------- 暗角 ---------------- */
    var vigGrad = null, vigH = 0;
    var stasisGrad = null;      // 迟滞的全屏边缘冷光（缓存的径向渐变）
    /* ---------------- 地图边界 ----------------
     * 大地图不是无限海：走到边就是一圈发着冷光的能量栅，外面是彻底的深黑。
     * 玩家被顶住的同时，视觉上立刻明白「这张图到头了」。 */
    function renderMapBounds(WW, WH) {
      var B = 5200;
      ctx.fillStyle = '#01050a';
      ctx.fillRect(-B, -B, WW + B * 2, B);       // 上
      ctx.fillRect(-B, WH, WW + B * 2, B);       // 下
      ctx.fillRect(-B, 0, B, WH);                // 左
      ctx.fillRect(WW, 0, B, WH);                // 右

      var pulse = 0.5 + 0.5 * Math.sin(time * 1.5);
      var band = 170;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      var gt = ctx.createLinearGradient(0, 0, 0, band);
      gt.addColorStop(0, 'rgba(85,235,228,0.30)');
      gt.addColorStop(1, 'rgba(85,235,228,0)');
      ctx.fillStyle = gt; ctx.fillRect(0, 0, WW, band);
      var gb2 = ctx.createLinearGradient(0, WH, 0, WH - band);
      gb2.addColorStop(0, 'rgba(85,235,228,0.26)');
      gb2.addColorStop(1, 'rgba(85,235,228,0)');
      ctx.fillStyle = gb2; ctx.fillRect(0, WH - band, WW, band);
      var gl = ctx.createLinearGradient(0, 0, band, 0);
      gl.addColorStop(0, 'rgba(85,225,244,0.28)');
      gl.addColorStop(1, 'rgba(85,225,244,0)');
      ctx.fillStyle = gl; ctx.fillRect(0, 0, band, WH);
      var gr2 = ctx.createLinearGradient(WW, 0, WW - band, 0);
      gr2.addColorStop(0, 'rgba(85,225,244,0.28)');
      gr2.addColorStop(1, 'rgba(85,225,244,0)');
      ctx.fillStyle = gr2; ctx.fillRect(WW - band, 0, band, WH);
      ctx.restore();

      // 边界线本体 + 内侧一圈流动的虚线（只在视口附近画，别每帧铺满整张地图）
      var vx0 = camX - 260, vx1 = camX + W + 260, vy0 = camY - 260, vy1 = camY + H + 260;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = 'rgba(155,255,242,' + (0.46 + 0.30 * pulse).toFixed(2) + ')';
      ctx.lineWidth = 3;
      ctx.strokeRect(0, 0, WW, WH);
      if (typeof ctx.setLineDash === 'function') {
        ctx.setLineDash([28, 24]);
        ctx.lineDashOffset = -time * 46;
        ctx.strokeStyle = 'rgba(125,240,238,0.26)';
        ctx.lineWidth = 2;
        ctx.strokeRect(16, 16, WW - 32, WH - 32);
        ctx.setLineDash([]);
        ctx.lineDashOffset = 0;
      }
      var step = 260;
      for (var bx = 0; bx <= WW; bx += step) {
        if (bx < vx0 || bx > vx1) continue;
        drawGlow(glowCyan, bx, 0, 44 + pulse * 10, 0.30);
        drawGlow(glowCyan, bx, WH, 44 + pulse * 10, 0.30);
      }
      for (var byy = 0; byy <= WH; byy += step) {
        if (byy < vy0 || byy > vy1) continue;
        drawGlow(glowCyan, 0, byy, 44 + pulse * 10, 0.26);
        drawGlow(glowCyan, WW, byy, 44 + pulse * 10, 0.26);
      }
      ctx.restore();
    }

    function renderVignette() {
      /* 大地图要「视野明亮」：暗角只压最外一圈，中心 60% 完全放亮。
       * 原来的 0.86 边缘死黑在整屏自由移动 + 相机跟随下会把地图边缘糊成一片，看不出边界 */
      if (!vigGrad || vigH !== H) {
        vigGrad = ctx.createRadialGradient(W / 2, H * 0.52, H * 0.62, W / 2, H * 0.52, H * 1.18);
        vigGrad.addColorStop(0, 'rgba(0,0,0,0)');
        vigGrad.addColorStop(0.65, 'rgba(0,8,12,0.10)');
        vigGrad.addColorStop(1, 'rgba(0,4,8,0.46)');
        vigH = H;
      }
      ctx.fillStyle = vigGrad;
      ctx.fillRect(0, 0, W, H);
    }

    /* ---------------- HUD ---------------- */
    var hudGrad = null, hudH = 0;
    /* ------------------------------------------------------------------ *
     * 流派字形：八个几何符号。不看名字、只看轮廓也能认出这条线是什么
     * ------------------------------------------------------------------ */
    function drawSkillGlyph(kind, x, y, s, rgb) {
      var col = 'rgba(' + rgb + ',1)';
      ctx.save();
      ctx.translate(x, y);
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = Math.max(2, s * 0.16);
      ctx.lineCap = 'round';
      if (kind === 'spread') {
        for (var i = -1; i <= 1; i++) {
          ctx.beginPath();
          ctx.moveTo(Math.sin(i * 0.55) * s * 0.15, s * 0.55);
          ctx.lineTo(Math.sin(i * 0.55) * s * 1.0, -s * 0.75);
          ctx.stroke();
        }
      } else if (kind === 'bolt') {
        ctx.beginPath();
        ctx.moveTo(s * 0.25, -s);
        ctx.lineTo(-s * 0.42, s * 0.06);
        ctx.lineTo(s * 0.02, s * 0.10);
        ctx.lineTo(-s * 0.22, s);
        ctx.stroke();
      } else if (kind === 'snow') {
        for (var a2 = 0; a2 < 3; a2++) {
          var ang2 = a2 * Math.PI / 3;
          ctx.beginPath();
          ctx.moveTo(Math.cos(ang2) * -s, Math.sin(ang2) * -s);
          ctx.lineTo(Math.cos(ang2) * s, Math.sin(ang2) * s);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.28, 0, TAU);
        ctx.stroke();
      } else if (kind === 'missile') {
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.lineTo(s * 0.42, s * 0.18);
        ctx.lineTo(0, s * 0.02);
        ctx.lineTo(-s * 0.42, s * 0.18);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(0, s * 0.28);
        ctx.lineTo(0, s * 0.95);
        ctx.stroke();
      } else if (kind === 'fire') {
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.quadraticCurveTo(s * 0.78, s * 0.05, 0, s);
        ctx.quadraticCurveTo(-s * 0.78, s * 0.05, 0, -s);
        ctx.fill();
      } else if (kind === 'beam') {
        ctx.beginPath();
        ctx.moveTo(-s, -s); ctx.lineTo(s, s);
        ctx.stroke();
        ctx.lineWidth = Math.max(1, s * 0.08);
        ctx.beginPath();
        ctx.moveTo(-s, -s * 0.2); ctx.lineTo(s * 0.2, s);
        ctx.stroke();
      } else if (kind === 'orbit') {
        ctx.beginPath();
        ctx.ellipse(0, 0, s, s * 0.55, 0, 0, TAU);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(s * 0.9, 0, s * 0.20, 0, TAU);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(-s * 0.9, 0, s * 0.20, 0, TAU);
        ctx.fill();
      } else if (kind === 'hole') {
        for (var sp2 = 0; sp2 < 2; sp2++) {
          ctx.beginPath();
          for (var q2 = 0; q2 <= 26; q2++) {
            var tq = q2 / 26;
            var rrq = s * (0.12 + 0.88 * tq);
            var aaq = tq * 3.4 + sp2 * Math.PI;
            var px2 = Math.cos(aaq) * rrq, py2 = Math.sin(aaq) * rrq * 0.9;
            if (q2 === 0) ctx.moveTo(px2, py2); else ctx.lineTo(px2, py2);
          }
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.16, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    /* ------------------------------------------------------------------ *
     * 左下角技能条：这一局我到底拿了哪几条流派、各自几级，一眼看全
     * ------------------------------------------------------------------ */
    function renderSkillBar() {
      if (state !== 'playing' && state !== 'levelup' && state !== 'paused') return;
      var owned = [];
      for (var i = 0; i < SKILL_POOL.length; i++) {
        var id = SKILL_POOL[i];
        var l2 = lv[id] || 0;
        if (l2 > 0) owned.push({ id: id, lv: l2, st: SKILL_STYLE[id] });
      }
      if (!owned.length) return;
      owned.sort(function (a, b) { return b.lv - a.lv; });
      var chipW = 96, chipH = 34, gap = 8;
      var x0 = 26, y0 = H - chipH - 20;
      ctx.save();
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      for (var k = 0; k < owned.length; k++) {
        var o = owned[k];
        var cx = x0 + k * (chipW + gap);
        if (cx + chipW > W * 0.52) break;      // 别越过屏幕中线，右边留给大招按钮
        var isMax = o.lv >= MAX_LV;
        ctx.fillStyle = 'rgba(3,14,20,0.62)';
        roundRect(cx, y0, chipW, chipH, 9, 'rgba(3,14,20,0.62)');
        ctx.strokeStyle = 'rgba(' + o.st.col + ',' + (isMax ? 0.95 : 0.45) + ')';
        ctx.lineWidth = isMax ? 2 : 1.2;
        ctx.beginPath();
        ctx.moveTo(cx + 9, y0);
        ctx.lineTo(cx + chipW - 9, y0);
        ctx.quadraticCurveTo(cx + chipW, y0, cx + chipW, y0 + 9);
        ctx.lineTo(cx + chipW, y0 + chipH - 9);
        ctx.quadraticCurveTo(cx + chipW, y0 + chipH, cx + chipW - 9, y0 + chipH);
        ctx.lineTo(cx + 9, y0 + chipH);
        ctx.quadraticCurveTo(cx, y0 + chipH, cx, y0 + chipH - 9);
        ctx.lineTo(cx, y0 + 9);
        ctx.quadraticCurveTo(cx, y0, cx + 9, y0);
        ctx.closePath();
        ctx.stroke();
        drawSkillGlyph(o.st.kind, cx + 17, y0 + chipH / 2, 11, o.st.col);
        ctx.fillStyle = 'rgba(' + o.st.col + ',1)';
        ctx.font = 'bold 15px sans-serif';
        ctx.fillText(o.st.short, cx + 33, y0 + chipH / 2 - 6);
        // 等级：五个小格，满级描金边
        for (var p = 0; p < MAX_LV; p++) {
          ctx.fillStyle = p < o.lv ? 'rgba(' + o.st.col + ',1)' : 'rgba(255,255,255,0.16)';
          ctx.fillRect(cx + 33 + p * 10, y0 + chipH / 2 + 5, 7, 4);
        }
        if (o.lv > MAX_LV) {
          ctx.fillStyle = 'rgba(255,232,170,1)';
          ctx.font = 'bold 11px sans-serif';
          ctx.fillText('+' + (o.lv - MAX_LV), cx + chipW - 16, y0 + chipH / 2 + 5);
        }
      }
      ctx.restore();
    }

    /* ------------------------------------------------------------------ *
     * 流派签名演出：选到这条卡时，在机体周围放一次「这条流派专属」的爆点。
     * 不靠文字说明，靠形状和颜色，让玩家记住自己点的是什么
     * ------------------------------------------------------------------ */
    function skillSignature(id, st) {
      if (!st) return;
      var p = player, rgb = st.col;
      ring(p.x, p.y, 170, 0);
      ring(p.x, p.y, 250, 1);
      // 起手火星：小颗粒 + 高初速，铺开成放射状而不是在脚下一团团成白棉花
      skillSpark(p.x, p.y, 24, 'rgba(' + rgb + ',1)', 980, 5.5, 0.7);
      if (id === 'arc') {
        // 落雷：天上劈一条 + 三条向四周弹开的电弧
        addBolt(p.x, p.y - 760, p.x, p.y, 'rgba(' + rgb + ',', 8, 44);
        for (var i = 0; i < 3; i++) {
          var a = -0.9 + i * 0.9;
          addBolt(p.x, p.y, p.x + Math.cos(a) * 300, p.y + Math.sin(a) * 300, 'rgba(' + rgb + ',', 6, 36);
        }
        skillSpark(p.x, p.y, 18, 'rgba(215,230,255,1)', 1050, 6, 0.55);
        skillSpark(p.x, p.y, 10, 'rgba(255,255,255,1)', 820, 4, 0.4);
        sfx('power', 0.6);
      } else if (id === 'frost') {
        // 冰爆：三圈蓝色环 + 满天碎冰（方形碎片，落地感更像冰）
        for (var f2 = 0; f2 < 3; f2++) ring(p.x, p.y, 130 + f2 * 110, 0);
        skillSpark(p.x, p.y, 26, 'rgba(' + rgb + ',1)', 820, 5.5, 0.85);
        skillSpark(p.x, p.y, 10, 'rgba(255,255,255,1)', 700, 3.8, 0.5);
        sfx('hit', 0.7);
      } else if (id === 'flame') {
        skillSpark(p.x, p.y, 32, 'rgba(255,150,70,1)', 820, 7, 0.9, -180);
        skillSpark(p.x, p.y, 14, 'rgba(255,232,160,1)', 640, 5, 0.7, -240);
        ring(p.x, p.y, 220, 1);
        for (var fw2 = 0; fw2 < 2; fw2++) {
          var wa = rand(0, TAU), wd = rand(90, 190);
          fireWalls.push({ x: p.x + Math.cos(wa) * wd, y: p.y + Math.sin(wa) * wd, r: 62, t: 0, tick: 0 });
        }
        sfx('boss', 0.35);
      } else if (id === 'laser') {
        skillSpark(p.x, p.y, 20, 'rgba(' + rgb + ',1)', 980, 6, 0.5, 0);
        ring(p.x, p.y, 300, 1);
        addBolt(p.x, p.y, p.x - 900, p.y, 'rgba(' + rgb + ',', 10, 8);
        addBolt(p.x, p.y, p.x + 900, p.y, 'rgba(' + rgb + ',', 10, 8);
        sfx('fireCharged', 0.8);
      } else if (id === 'orbit') {
        for (var ob = 0; ob < 12; ob++) {
          var oa = ob / 12 * TAU;
          skillSpark(p.x + Math.cos(oa) * 96, p.y + Math.sin(oa) * 96, 3, 'rgba(' + rgb + ',1)', 210, 6, 0.6);
        }
        ring(p.x, p.y, 150, 0);
        sfx('power', 0.5);
      } else if (id === 'gravity') {
        ring(p.x, p.y, 340, 0);
        ring(p.x, p.y, 240, 0);
        skillSpark(p.x, p.y, 30, 'rgba(' + rgb + ',1)', 300, 9, 0.9, 0);
        sfx('empty', 0.5);
      } else if (id === 'seek') {
        for (var ms = 0; ms < 6; ms++) {
          var ma = ms / 6 * TAU;
          skillSpark(p.x + Math.cos(ma) * 40, p.y + Math.sin(ma) * 40, 4, 'rgba(' + rgb + ',1)', 520, 8, 0.6);
        }
        ring(p.x, p.y, 200, 1);
        sfx('fire', 0.7);
      } else {
        // 裂浪：正面扇形的一排火花，像弹幕刚掀开
        for (var sd = -3; sd <= 3; sd++) {
          var sa = -Math.PI / 2 + sd * 0.22;
          skillSpark(p.x + Math.cos(sa) * 40, p.y + Math.sin(sa) * 40, 4, 'rgba(' + rgb + ',1)', 620, 8, 0.5);
        }
        sfx('fire', 0.6);
      }
    }

    /* ------------------------------------------------------------------ *
     * 里程碑演出：某条流派升到 3 级（形态质变）或 5 级（终极形态）时，
     * 不只是横幅上多写一行字 —— 该流派会在整个视野里放一次大动作。
     * ------------------------------------------------------------------ */
    function skillMilestone(id, st, lvl) {
      if (!st) return;
      var p = player, rgb = st.col;
      var vw = viewW(), vh = viewH();
      var big = lvl >= 5;
      for (var r0 = 0; r0 < (big ? 4 : 3); r0++) ring(p.x, p.y, 210 + r0 * 150, r0 % 2);
      // 起手一圈细碎火星：颗粒小、初速高，散得开才不像一团棉花；大颗白光只留几粒当芯
      skillSpark(p.x, p.y, big ? 30 : 20, 'rgba(' + rgb + ',1)', 1300, 5.5, 0.9);
      skillSpark(p.x, p.y, big ? 8 : 6, 'rgba(255,255,255,1)', 900, 4, 0.55);
      ring(p.x, p.y, 110, 0);
      if (id === 'arc') {
        // 全视野落雷网：从机体连到视野里 10 个随机点，再把它们串成一张网
        var netN = big ? 12 : 9;
        var pts = [];
        for (var i = 0; i < netN; i++) pts.push({ x: camX + rand(110, vw - 110), y: camY + rand(90, vh - 110) });
        for (var j = 0; j < pts.length; j++) {
          addBolt(p.x, p.y, pts[j].x, pts[j].y, 'rgba(' + rgb + ',', big ? 7.5 : 6, 42);
          if (j > 0) addBolt(pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y, 'rgba(' + rgb + ',', 5, 34);
        }
        for (var j2 = 0; j2 < pts.length; j2++) {
          addBolt(pts[j2].x, pts[j2].y - 520, pts[j2].x, pts[j2].y, 'rgba(210,225,255,', 4.5, 26);
          ring(pts[j2].x, pts[j2].y, 90, 0);
        }
        sfx('power', 0.9);
      } else if (id === 'flame') {
        // 陨石雨：3 级三颗、5 级五颗同时砸满整个视野
        var mn = big ? 5 : 3;
        for (var m = 0; m < mn; m++) {
          var mx = camX + vw * (0.16 + 0.68 * (mn === 1 ? 0.5 : m / (mn - 1))) + rand(-60, 60);
          var my = camY + vh * (0.34 + 0.30 * ((m % 2) ? 1 : 0)) + rand(-40, 40);
          spawnMeteor(clamp(mx, camX + 100, camX + vw - 100), clamp(my, camY + 110, camY + vh - 110),
            (2.2 + 5 * 1.5) * fuseMul, big ? 160 : 132);
        }
        sfx('boss', 0.5);
      } else if (id === 'frost') {
        // 全场结霜：视野里零星炸开冰环 + 飘雪
        var fn = big ? 9 : 6;
        for (var f = 0; f < fn; f++) {
          var fx = camX + rand(120, vw - 120), fy = camY + rand(100, vh - 120);
          ring(fx, fy, 130 + rand(0, 40), 0);
          skillSpark(fx, fy, 4, 'rgba(' + rgb + ',1)', 560, 5, 0.6);
        }
        // 飘雪：整片视野里散点落下，而不是挤在一处堆成一团白点
        for (var sn = 0; sn < (big ? 26 : 16); sn++) {
          skillSpark(camX + rand(30, vw - 30), camY + rand(30, vh * 0.55), 1, 'rgba(220,245,255,1)', 50, 4, 1.5, 120);
        }
        sfx('hit', 0.8);
      } else if (id === 'laser') {
        // 十字贯穿：横竖各一道白紫光束切过整片视野
        addBolt(camX + 10, p.y, camX + vw - 10, p.y, 'rgba(' + rgb + ',', big ? 14 : 11, 10);
        addBolt(p.x, camY + 10, p.x, camY + vh - 10, 'rgba(' + rgb + ',', big ? 14 : 11, 10);
        if (big) {
          addBolt(camX + 10, camY + vh * 0.3, camX + vw - 10, camY + vh * 0.7, 'rgba(' + rgb + ',', 8, 14);
          addBolt(camX + vw - 10, camY + vh * 0.3, camX + 10, camY + vh * 0.7, 'rgba(' + rgb + ',', 8, 14);
        }
        sfx('fireCharged', 0.9);
      } else if (id === 'orbit') {
        // 刃环外扩：一圈光刃碎片向四周扫出去
        var bn = big ? 26 : 18;
        for (var b = 0; b < bn; b++) {
          var ba = b / bn * TAU;
          addBolt(p.x + Math.cos(ba) * 90, p.y + Math.sin(ba) * 90,
            p.x + Math.cos(ba) * 430, p.y + Math.sin(ba) * 430, 'rgba(' + rgb + ',', 5.5, 10);
          skillSpark(p.x + Math.cos(ba) * 400, p.y + Math.sin(ba) * 400, 2, 'rgba(' + rgb + ',1)', 220, 6, 0.6);
        }
        sfx('power', 0.7);
      } else if (id === 'gravity') {
        // 坍缩涟漪：多圈紫环 + 全屏紫尘向心
        for (var g = 0; g < (big ? 5 : 4); g++) ring(p.x, p.y, 420 - g * 70, 1);
        for (var k2 = 0; k2 < 30; k2++) {
          var ga = rand(0, TAU), gd = rand(180, 420);
          skillSpark(p.x + Math.cos(ga) * gd, p.y + Math.sin(ga) * gd, 1, 'rgba(' + rgb + ',1)', 90, 5, 0.9, 0);
        }
        sfx('empty', 0.7);
      } else if (id === 'seek') {
        // 导弹齐射：朝视野里最近的几个目标各甩一组追踪尾焰
        for (var s2 = 0; s2 < (big ? 16 : 10); s2++) {
          var sa2 = s2 / (big ? 16 : 10) * TAU;
          skillSpark(p.x, p.y, 2, 'rgba(' + rgb + ',1)', 820, 7, 0.55);
          addBolt(p.x, p.y, p.x + Math.cos(sa2) * 240, p.y + Math.sin(sa2) * 240, 'rgba(' + rgb + ',', 4, 22);
        }
        sfx('fire', 0.8);
      } else {
        // 裂浪：整圈弹幕浪，16 道向外的浪尖
        var wn = big ? 24 : 16;
        for (var w2 = 0; w2 < wn; w2++) {
          var wa2 = w2 / wn * TAU;
          skillSpark(p.x + Math.cos(wa2) * 60, p.y + Math.sin(wa2) * 60, 3, 'rgba(' + rgb + ',1)', 780, 8, 0.6);
        }
        ring(p.x, p.y, 420, 0);
        sfx('fire', 0.8);
      }
    }

    function renderHUD() {
      // 顶部压暗，保证数字压在敌机上也看得清
      if (!hudGrad || hudH !== H) {
        hudGrad = ctx.createLinearGradient(0, 0, 0, Math.min(120, H * 0.20));
        hudGrad.addColorStop(0, 'rgba(1,8,10,0.62)');
        hudGrad.addColorStop(0.55, 'rgba(1,8,10,0.28)');
        hudGrad.addColorStop(1, 'rgba(1,8,10,0)');
        hudH = H;
      }
      ctx.fillStyle = hudGrad;
      ctx.fillRect(0, 0, W, Math.min(120, H * 0.20));

      var pad = 34;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';

      // 等级
      ctx.fillStyle = 'rgba(220,255,248,0.95)';
      ctx.font = 'bold 27px sans-serif';
      ctx.fillText('Lv ' + level, pad, pad - 6);

      // 四条槽整体收窄左移（300 → 196）：原来占到 x=424，和正中的大分数横竖都打架。
      // 收窄后右半屏整块留给分数、命、防线
      // 三条槽让到「Lv N」标题右侧再叠（原来从 pad+8 起，标题直接压在经验条上，三条槽也互相挤成一团）
      var bx = pad + 80, bw = 168, bh = 11;

      // 经验条：离下一张卡还有多远
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(bx - 2, pad - 6, bw + 4, bh + 4);
      ctx.fillStyle = 'rgba(28,58,62,0.65)';
      ctx.fillRect(bx, pad - 4, bw, bh);
      // 上条 = 本波推进：条满就开下一波、发一次三选一
      var xr = clamp(1 - waveTimer / CFG.waveTime, 0, 1);
      var xg = ctx.createLinearGradient(bx, 0, bx + bw, 0);
      xg.addColorStop(0, '#3ff0c8');
      xg.addColorStop(1, '#bfffe6');
      ctx.fillStyle = xg;
      ctx.fillRect(bx, pad - 4, bw * xr, bh);

      // 过载槽：满了自动打一波爆发
      var oy = pad + 15;
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(bx - 2, oy - 2, bw + 4, bh + 4);
      ctx.fillStyle = 'rgba(58,34,22,0.7)';
      ctx.fillRect(bx, oy, bw, bh);
      var orr = clamp(player.energy / CFG.energyMax, 0, 1);
      var og = ctx.createLinearGradient(bx, 0, bx + bw, 0);
      og.addColorStop(0, '#ff7a3c');
      og.addColorStop(1, '#ffd08a');
      ctx.fillStyle = og;
      ctx.fillRect(bx, oy, bw * orr, bh);
      if (player.overloadT > 0) {
        ctx.strokeStyle = 'rgba(255,242,205,' + (0.5 + 0.5 * Math.sin(time * 14)) + ')';
        ctx.lineWidth = 3;
        ctx.strokeRect(bx - 4, oy - 4, bw + 8, bh + 8);
      }
      // 标签全部画在条内左侧：条右外侧 462px 起会和正中分数（540 起）打架，
      // 之前的「过载」「鱼群 3.2s」其实一直被分数压着。
      // 条一满就是整片亮色，标签必须带阴影才读得出来
      ctx.shadowColor = 'rgba(0,6,8,0.9)';
      ctx.shadowBlur = 5;
      ctx.fillStyle = 'rgba(255,244,228,0.95)';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(player.overloadT > 0 ? '过载爆发' : '过载', bx + 6, oy + 1);

      // 终极技不再挤在顶部第三条：它现在有右下角那个圆按钮，进度看得更清楚
      // 击杀攒卡：一条细的金线。它不是第四条「槽」，是「还差几只就再来一张卡」的进度提示——
      // 玩家能看见它一直在涨，才会觉得「打得猛 = 升级快」这件事是真的
      var ky = oy + 34;
      var kr = clamp(killCardAcc / KILL_CARD_NEED, 0, 1);
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      ctx.fillRect(bx - 1, ky - 1, bw + 2, 8);
      ctx.fillStyle = 'rgba(52,40,18,0.7)';
      ctx.fillRect(bx, ky, bw, 6);
      var kg = ctx.createLinearGradient(bx, 0, bx + bw, 0);
      kg.addColorStop(0, '#c8963c');
      kg.addColorStop(1, '#ffe08a');
      ctx.fillStyle = kg;
      ctx.fillRect(bx, ky, bw * kr, 6);
      if (kr > 0.85) {
        ctx.strokeStyle = 'rgba(255,224,138,' + (0.4 + 0.6 * Math.sin(time * 15)) + ')';
        ctx.lineWidth = 2;
        ctx.strokeRect(bx - 3, ky - 3, bw + 6, 12);
      }
      // 「火力」也放条内左侧：原来右对齐到条右端，正好压在正中的大分数上
      ctx.fillStyle = 'rgba(255,250,232,0.96)';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText('火力 ' + killCardAcc + '/' + KILL_CARD_NEED, bx + 6, ky + 6);
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';

      // 右下角：终极技充能按钮（充满后跳动，点一下释放）
      renderUltButton();

      // 机体血条：一条连续的血，不再画一排命数圆点。
      // 1 点命当 100 血、防线接在后面，所以「血条长度」= 还能扛多少。
      var hw2 = 198, hh2 = 17;
      var hx2 = W - pad - hw2, hy2 = pad + 8;
      var hpFull = lifeMax * 100 + guardMax;
      var hpNow = Math.max(0, player.lives * 100 + guard);
      var hr2 = clamp(hpNow / Math.max(1, hpFull), 0, 1);
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      roundRect(hx2 - 3, hy2 - 3, hw2 + 6, hh2 + 6, 10, ctx.fillStyle);
      ctx.fillStyle = 'rgba(22,40,50,0.8)';
      roundRect(hx2, hy2, hw2, hh2, 8, ctx.fillStyle);
      var hgr = ctx.createLinearGradient(hx2, 0, hx2 + hw2, 0);
      if (hr2 > 0.6) { hgr.addColorStop(0, '#33d3a3'); hgr.addColorStop(1, '#a6ffe0'); }
      else if (hr2 > 0.3) { hgr.addColorStop(0, '#ffb84d'); hgr.addColorStop(1, '#ffe08a'); }
      else { hgr.addColorStop(0, '#ff5548'); hgr.addColorStop(1, '#ff9d8a'); }
      if (hr2 > 0.004) {
        ctx.fillStyle = hgr;
        roundRect(hx2, hy2, hw2 * hr2, hh2, 8, ctx.fillStyle);
      }
      // 命数刻度：每 100 血一道细线，还能一眼数出剩几条命
      ctx.strokeStyle = 'rgba(3,12,18,0.8)';
      ctx.lineWidth = 2;
      for (var li2 = 1; li2 < lifeMax; li2++) {
        var lx2 = hx2 + hw2 * ((li2 * 100 + guardMax) / hpFull);
        if (lx2 <= hx2 + 4 || lx2 >= hx2 + hw2 - 4) continue;
        // 只画在条的下缘一小截，避开中间那行「机体 x / y」文字
        ctx.beginPath();
        ctx.moveTo(lx2, hy2 + hh2 - 6);
        ctx.lineTo(lx2, hy2 + hh2);
        ctx.stroke();
      }
      if (guardHit > 0) {
        ctx.strokeStyle = 'rgba(255,120,110,' + Math.min(1, guardHit * 1.6) + ')';
        ctx.lineWidth = 3;
        ctx.strokeRect(hx2 - 5, hy2 - 5, hw2 + 10, hh2 + 10);
        guardHit -= 0.02;
      }
      ctx.fillStyle = 'rgba(236,255,250,0.97)';
      ctx.font = 'bold 14px sans-serif';
      ctx.shadowColor = 'rgba(2,10,14,0.8)';
      ctx.shadowBlur = 5;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('机体 ' + Math.round(hpNow) + ' / ' + Math.round(hpFull), hx2 + hw2 / 2, hy2 + hh2 / 2);
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';

      // 分数 / 关卡
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(230,255,250,0.96)';
      // 分数收一档：原来 62px 压槽，横屏再缩到 36px，给中间的战斗区留呼吸
      ctx.font = 'bold 36px sans-serif';
      ctx.fillText(String(score), W / 2, pad + 48);
      ctx.font = '19px sans-serif';
      ctx.fillStyle = 'rgba(170,230,222,0.85)';
      var stageTxt = mode === 'endless'
        ? '无尽 · 第 ' + wave + ' 波'
        : '第 ' + stage + ' 关 · ' + Math.min(wave, STAGE_WAVES) + '/' + STAGE_WAVES + ' 波';
      ctx.fillText(stageTxt, W / 2, pad + 86);
      // 「本关弱点」放左边独立一格，不跟居中的关卡文案抢位置：
      // 玩家不用翻攻略就知道这局该往哪个元素堆
      var ew = ELEMS[stageWeak];
      ctx.font = 'bold 15px sans-serif';
      var elTxt = '弱 ' + ew.name;
      var elW = ctx.measureText(elTxt).width + 16;
      var ex = pad, ey = pad + 86 - 14;
      ctx.fillStyle = 'rgba(10,26,30,0.72)';
      ctx.fillRect(ex, ey, elW, 20);
      ctx.fillStyle = ew.col + '0.95)';
      ctx.fillRect(ex, ey, 4, 20);
      ctx.textAlign = 'left';
      ctx.fillText(elTxt, ex + 9, pad + 86);
      ctx.textAlign = 'center';

      // Boss 血条
      var bossE = null;
      for (var k = 0; k < enemies.active.length; k++) {
        if (enemies.active[k].isBoss) bossE = enemies.active[k];
      }
      if (bossE) {
        var bwd = W - pad * 2, top = pad + 108;
        ctx.fillStyle = 'rgba(0,0,0,0.55)';
        ctx.fillRect(pad - 2, top - 2, bwd + 4, 16);
        var bg2 = ctx.createLinearGradient(pad, 0, pad + bwd, 0);
        bg2.addColorStop(0, '#ff6b35');
        bg2.addColorStop(1, '#ffd08a');
        ctx.fillStyle = bg2;
        ctx.fillRect(pad, top, bwd * clamp(bossE.hp / bossE.maxHp, 0, 1), 12);
        ctx.fillStyle = 'rgba(255,220,200,0.8)';
        ctx.font = '18px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(bossE.bossName || '深海巨口', W / 2, top + 22);
      }

      // 暂停入口：右上角方块，两根竖条
      var pr = pauseRect();
      ctx.fillStyle = 'rgba(10,26,30,0.50)';
      roundRect(pr.x, pr.y, pr.w, pr.h, 8, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(150,230,220,0.42)';
      ctx.lineWidth = 2;
      ctx.strokeRect(pr.x, pr.y, pr.w, pr.h);
      ctx.fillStyle = 'rgba(195,255,240,0.9)';
      var pxc = pr.x + pr.w / 2, pyc = pr.y + pr.h / 2;
      ctx.fillRect(pxc - 8, pyc - 10, 5, 20);
      ctx.fillRect(pxc + 3, pyc - 10, 5, 20);

      // 自动战斗开关：亮着就是开着
      var ar = autoBtnRect();
      ctx.fillStyle = autoBattle ? 'rgba(255,190,110,0.22)' : 'rgba(10,26,30,0.50)';
      roundRect(ar.x, ar.y, ar.w, ar.h, 8, ctx.fillStyle);
      ctx.strokeStyle = autoBattle ? 'rgba(255,205,140,0.9)' : 'rgba(150,230,220,0.42)';
      ctx.lineWidth = 2;
      ctx.strokeRect(ar.x, ar.y, ar.w, ar.h);
      ctx.fillStyle = autoBattle ? 'rgba(255,238,200,0.98)' : 'rgba(170,215,215,0.72)';
      ctx.font = 'bold 16px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('AUTO', ar.x + ar.w / 2, ar.y + ar.h / 2 + 1);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    /* ---------------- 升级三选一 ---------------- */
    var CARD_STYLE = [
      { fill: 'rgba(46,200,170,0.14)', line: 'rgba(80,245,205,0.85)', glow: 'rgba(80,245,205,0.85)', hi: 'rgba(120,255,225,0.95)' },  // 光刺
      { fill: 'rgba(80,150,240,0.14)', line: 'rgba(130,200,255,0.85)', glow: 'rgba(110,190,255,0.85)', hi: 'rgba(180,225,255,0.95)' }, // 电弧
      { fill: 'rgba(110,190,235,0.14)', line: 'rgba(160,225,255,0.85)', glow: 'rgba(150,220,255,0.85)', hi: 'rgba(205,240,255,0.95)' }, // 低温
      { fill: 'rgba(140,220,130,0.13)', line: 'rgba(185,255,160,0.85)', glow: 'rgba(175,255,150,0.85)', hi: 'rgba(215,255,190,0.95)' }, // 追踪
      { fill: 'rgba(230,150,80,0.16)', line: 'rgba(255,180,110,0.9)', glow: 'rgba(255,175,105,0.9)', hi: 'rgba(255,225,180,0.95)' },   // 光爆
      { fill: 'rgba(240,110,60,0.16)', line: 'rgba(255,145,90,0.9)', glow: 'rgba(255,140,80,0.9)', hi: 'rgba(255,205,170,0.95)' },    // 灼烧
      { fill: 'rgba(150,190,60,0.15)', line: 'rgba(190,235,95,0.9)', glow: 'rgba(185,230,90,0.9)', hi: 'rgba(225,255,175,0.95)' },     // 腐蚀
      { fill: 'rgba(120,220,255,0.16)', line: 'rgba(170,240,255,0.95)', glow: 'rgba(160,235,255,0.95)', hi: 'rgba(215,250,255,1)' },   // 激光
      { fill: 'rgba(200,160,255,0.16)', line: 'rgba(215,180,255,0.9)', glow: 'rgba(205,170,255,0.9)', hi: 'rgba(235,215,255,1)' },     // 环绕
      { fill: 'rgba(120,140,230,0.16)', line: 'rgba(160,180,255,0.9)', glow: 'rgba(150,170,255,0.9)', hi: 'rgba(200,215,255,0.95)' },   // 引力
      { fill: 'rgba(255,120,180,0.16)', line: 'rgba(255,160,205,0.9)', glow: 'rgba(255,150,200,0.9)', hi: 'rgba(255,205,230,0.95)' },   // 吞噬
      { fill: 'rgba(160,220,255,0.18)', line: 'rgba(200,240,255,0.95)', glow: 'rgba(190,235,255,0.95)', hi: 'rgba(235,250,255,1)' }      // 迟滞
    ];

    // 卡片右下角的流派符号（纯几何，低透明，用来填住空白）
    function drawGlyph(id, cx, cy, s, a, col) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.strokeStyle = col;
      ctx.globalAlpha = a;
      ctx.lineWidth = s * 0.11;
      ctx.lineCap = 'round';
      if (id === 'fusion') {
        // 融合技：左右两条弧在中间交汇，汇成一颗核 —— 两条线撞出新东西
        ctx.beginPath();
        ctx.arc(-s * 0.18, 0, s * 0.46, -1.15, 1.15);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(s * 0.18, 0, s * 0.46, Math.PI - 1.15, Math.PI + 1.15);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.13, 0, TAU);
        ctx.stroke();
        for (var fg = 0; fg < 4; fg++) {
          var fga = fg * TAU / 4 + Math.PI / 4;
          ctx.beginPath();
          ctx.moveTo(Math.cos(fga) * s * 0.24, Math.sin(fga) * s * 0.24);
          ctx.lineTo(Math.cos(fga) * s * 0.40, Math.sin(fga) * s * 0.40);
          ctx.stroke();
        }
      } else if (id === 'ult') {
        // 终极技：中心核 + 放射爆裂 + 外圈断弧，比五角星更像「要炸了」
        ctx.beginPath(); ctx.arc(0, 0, s * 0.16, 0, TAU); ctx.stroke();
        for (var ui2 = 0; ui2 < 8; ui2++) {
          var ua2 = ui2 * TAU / 8;
          var ui3 = ui2 % 2 === 0 ? 0.62 : 0.44;
          ctx.beginPath();
          ctx.moveTo(Math.cos(ua2) * s * 0.26, Math.sin(ua2) * s * 0.26);
          ctx.lineTo(Math.cos(ua2) * s * ui3, Math.sin(ua2) * s * ui3);
          ctx.stroke();
        }
        for (var ub2 = 0; ub2 < 4; ub2++) {
          var uba = ub2 * TAU / 4 + 0.28;
          ctx.beginPath();
          ctx.arc(0, 0, s * 0.72, uba, uba + 0.62);
          ctx.stroke();
        }
      } else if (id === 'shard') {
        for (var i = -1; i <= 1; i++) {
          ctx.beginPath();
          ctx.moveTo(i * s * 0.32, s * 0.5);
          ctx.lineTo(i * s * 0.32, -s * 0.45);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(-s * 0.16, -s * 0.2);
        ctx.lineTo(0, -s * 0.58);
        ctx.lineTo(s * 0.16, -s * 0.2);
        ctx.stroke();
      } else if (id === 'arc') {
        ctx.beginPath();
        ctx.moveTo(s * 0.22, -s * 0.6);
        ctx.lineTo(-s * 0.16, 0);
        ctx.lineTo(s * 0.1, 0);
        ctx.lineTo(-s * 0.22, s * 0.6);
        ctx.stroke();
      } else if (id === 'frost') {
        for (var k = 0; k < 3; k++) {
          var an = k * Math.PI / 3;
          ctx.beginPath();
          ctx.moveTo(Math.cos(an) * s * 0.58, Math.sin(an) * s * 0.58);
          ctx.lineTo(-Math.cos(an) * s * 0.58, -Math.sin(an) * s * 0.58);
          ctx.stroke();
        }
      } else if (id === 'seek') {
        ctx.beginPath(); ctx.arc(0, 0, s * 0.55, 0, TAU); ctx.stroke();
        ctx.beginPath(); ctx.arc(0, 0, s * 0.22, 0, TAU); ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s * 0.55, 0); ctx.lineTo(s * 0.72, 0);
        ctx.stroke();
      } else if (id === 'burst') {
        ctx.beginPath(); ctx.arc(0, 0, s * 0.28, 0, TAU); ctx.stroke();
        for (var q = 0; q < 8; q++) {
          var qa = q * TAU / 8;
          ctx.beginPath();
          ctx.moveTo(Math.cos(qa) * s * 0.42, Math.sin(qa) * s * 0.42);
          ctx.lineTo(Math.cos(qa) * s * 0.62, Math.sin(qa) * s * 0.62);
          ctx.stroke();
        }
      } else if (id === 'flame') {
        // 一团火苗：外轮廓 + 内焰
        ctx.beginPath();
        ctx.moveTo(-s * 0.3, s * 0.5);
        ctx.quadraticCurveTo(-s * 0.42, s * 0.05, 0, -s * 0.62);
        ctx.quadraticCurveTo(s * 0.42, s * 0.05, s * 0.3, s * 0.5);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, s * 0.42);
        ctx.quadraticCurveTo(-s * 0.12, s * 0.12, 0, -s * 0.12);
        ctx.quadraticCurveTo(s * 0.12, s * 0.12, 0, s * 0.42);
        ctx.stroke();
      } else if (id === 'venom') {
        // 三滴毒液
        for (var vd = -1; vd <= 1; vd++) {
          ctx.beginPath();
          ctx.arc(vd * s * 0.28, s * 0.12 + Math.abs(vd) * s * 0.1, s * 0.16, 0, TAU);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(vd * s * 0.28, -s * 0.5 + Math.abs(vd) * s * 0.1);
          ctx.lineTo(vd * s * 0.28, -s * 0.14 + Math.abs(vd) * s * 0.1);
          ctx.stroke();
        }
      } else if (id === 'laser') {
        // 贯穿光束 + 内芯
        ctx.beginPath();
        ctx.moveTo(-s * 0.62, s * 0.5);
        ctx.lineTo(s * 0.62, -s * 0.5);
        ctx.stroke();
        ctx.lineWidth = s * 0.05;
        ctx.beginPath();
        ctx.moveTo(-s * 0.5, s * 0.28);
        ctx.lineTo(s * 0.5, -s * 0.28);
        ctx.stroke();
      } else if (id === 'orbit') {
        // 轨道 + 两颗刀片
        ctx.beginPath(); ctx.arc(0, 0, s * 0.48, 0, TAU); ctx.stroke();
        for (var ob = 0; ob < 2; ob++) {
          var oa2 = ob * Math.PI + time * 0.6;
          var ox2 = Math.cos(oa2) * s * 0.48, oy2 = Math.sin(oa2) * s * 0.48;
          ctx.beginPath();
          ctx.moveTo(ox2, oy2 - s * 0.16);
          ctx.lineTo(ox2 + s * 0.12, oy2);
          ctx.lineTo(ox2, oy2 + s * 0.16);
          ctx.lineTo(ox2 - s * 0.12, oy2);
          ctx.closePath();
          ctx.stroke();
        }
      } else if (id === 'gravity') {
        // 向内收的同心圈
        for (var gg = 1; gg <= 3; gg++) {
          ctx.beginPath();
          ctx.arc(0, 0, s * 0.16 * gg, 0, TAU);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(0, 0, s * 0.07, 0, TAU);
        ctx.fillStyle = col;
        ctx.fill();
      } else if (id === 'devour') {
        // 螺旋向内收（把弹吸走）
        for (var dv = 0; dv < 3; dv++) {
          ctx.beginPath();
          var dr = s * 0.2 + dv * s * 0.16;
          ctx.arc(0, 0, dr, dv * 2.1 + time * 0.8, dv * 2.1 + time * 0.8 + Math.PI * 1.2);
          ctx.stroke();
        }
      } else if (id === 'stasis') {
        // 沙漏：上三角 + 下三角
        ctx.beginPath();
        ctx.moveTo(-s * 0.3, -s * 0.5); ctx.lineTo(s * 0.3, -s * 0.5);
        ctx.lineTo(-s * 0.3, s * 0.5); ctx.lineTo(s * 0.3, s * 0.5);
        ctx.closePath();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-s * 0.2, 0); ctx.lineTo(s * 0.2, 0);
        ctx.stroke();
      } else {
        // 通用强化：六边形
        ctx.beginPath();
        for (var hx = 0; hx < 6; hx++) {
          var ha = hx * TAU / 6 - Math.PI / 6;
          var px2 = Math.cos(ha) * s * 0.55, py2 = Math.sin(ha) * s * 0.55;
          if (hx === 0) ctx.moveTo(px2, py2);
          else ctx.lineTo(px2, py2);
        }
        ctx.closePath();
        ctx.stroke();
      }
      ctx.restore();
    }

    function renderLevelUp() {
      var t = levelupT;
      var pulse = 0.5 + 0.5 * Math.sin(time * 1.7);

      // 全屏压暗
      ctx.fillStyle = 'rgba(2,8,10,0.87)';
      ctx.fillRect(0, 0, W, H);

      // 中央呼吸光，让弹卡这一下「亮起来」
      var rg = ctx.createRadialGradient(W / 2, H * 0.5, 30, W / 2, H * 0.5, W * 1.1);
      rg.addColorStop(0, 'rgba(40,150,140,' + (0.18 + pulse * 0.07) + ')');
      rg.addColorStop(0.5, 'rgba(10,65,70,0.10)');
      rg.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = rg;
      ctx.fillRect(0, 0, W, H);

      // 缓慢旋转的星尘，静止界面也不死板
      ctx.save();
      ctx.translate(W / 2, H * 0.5);
      for (var s = 0; s < 36; s++) {
        var sa = time * 0.2 + s * 0.174 + (s % 3) * 0.8;
        var sr = 250 + (s % 8) * 95;
        var sx2 = Math.cos(sa) * sr * 0.92;
        var sy2 = Math.sin(sa) * sr * 1.45;
        ctx.fillStyle = 'rgba(150,255,240,' + (0.10 + 0.18 * ((s * 5) % 6) / 6) + ')';
        ctx.beginPath();
        ctx.arc(sx2, sy2, 2 + (s % 3), 0, TAU);
        ctx.fill();
      }
      ctx.restore();

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      // 标题：辉光 + 轻微呼吸
      var headY = Math.round(H * 0.105);
      ctx.save();
      ctx.shadowColor = 'rgba(90,255,220,0.9)';
      ctx.shadowBlur = 24 + pulse * 18;
      ctx.fillStyle = 'rgba(224,255,248,0.99)';
      ctx.font = 'bold 46px sans-serif';
      ctx.fillText('Lv ' + level, W / 2, headY);
      ctx.restore();

      var isUlt = cards.length && cards[0].tag === '终极强化';
      ctx.fillStyle = isUlt ? 'rgba(255,214,140,0.92)' : 'rgba(140,215,205,0.9)';
      ctx.font = '24px sans-serif';
      ctx.fillText(isUlt ? '终极技强化 · 选定之后这一局不再变' : '三选一 · 构筑这一局的火力', W / 2, headY + 40);

      if (pendingCards > 1) {
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(255,201,120,0.92)';
        ctx.font = 'bold 22px sans-serif';
        ctx.fillText('还有 ' + (pendingCards - 1) + ' 次选择', W - 44, headY);
        ctx.textAlign = 'center';
      }

      var hovIdx = (hover.on && cardExit <= 0) ? cardAt(hover.x, hover.y) : -1;

      // ---------- 最优推荐：三选一里主动告诉玩家「该点哪张」 ----------
      // 判分统一走 cardScoreOf() / bestCardIndex()，规则见那边注释，避免这里再写一套
      var br = bestCardIndex(cards);
      var recIdx = br.idx, recNote = br.notes;

      for (var i = 0; i < cards.length; i++) {
        var u = cards[i];
        var r = cardRect(i);
        // 卡面颜色 = 稀有度（蓝/紫/金/橙），不再按流派取色
        var rar = cardRar(u);
        var st = rar;
        var isUltCard = u.tag === '终极强化';
        var cur = (u.global || isUltCard) ? 0 : lv[u.id];
        var nextIsShift = !u.global && !isUltCard && !u.overcap && (cur + 1) >= 3;
        var isLegend = rar === RAR.legend;
        var isEpic = rar === RAR.epic;
        var isHov = hovIdx === i;
        var isPick = pickFx && pickFx.i === i;
        var isDead = pickFx && pickFx.i !== i;

        // 入场：三张依次从下方滑入
        var ap = clamp((t - i * 0.07) / 0.26, 0, 1);
        var ease = 1 - Math.pow(1 - ap, 3);
        var dyOff = (1 - ease) * 40;
        var sc = 0.93 + 0.07 * ease + (isHov ? 0.028 : 0);
        if (isPick) sc += 0.10 * clamp(pickFx.t / 0.2, 0, 1);

        ctx.save();
        ctx.globalAlpha = ease * (isDead ? 0.22 : 1);
        ctx.translate(r.x + r.w / 2, r.y + r.h / 2 + dyOff);
        ctx.scale(sc, sc);
        var x0 = -r.w / 2, y0 = -r.h / 2;

        // 外发光（稀有度越高越亮，金色/橙色额外加一层）
        ctx.save();
        ctx.shadowColor = st.glow;
        ctx.shadowBlur = isHov ? 46 : (isLegend ? 34 : (isEpic ? 28 : 18));
        ctx.fillStyle = st.fill;
        ctx.fillRect(x0, y0, r.w, r.h);
        ctx.restore();

        // 卡面竖向渐变：上亮下暗，有一点玻璃感
        var bg = ctx.createLinearGradient(0, y0, 0, y0 + r.h);
        bg.addColorStop(0, 'rgba(14,44,50,' + (isHov ? 0.96 : 0.9) + ')');
        bg.addColorStop(0.55, 'rgba(8,28,34,0.94)');
        bg.addColorStop(1, 'rgba(4,16,20,0.96)');
        ctx.fillStyle = bg;
        ctx.fillRect(x0, y0, r.w, r.h);

        // 顶部高光边
        ctx.fillStyle = 'rgba(190,255,240,' + (isHov ? 0.5 : 0.22) + ')';
        ctx.fillRect(x0, y0, r.w, 2);

        // 左侧稀有度色条（带发光）
        ctx.save();
        ctx.shadowColor = st.glow;
        ctx.shadowBlur = isHov ? 20 : 12;
        ctx.fillStyle = st.line;
        ctx.fillRect(x0, y0 + 8, 7, r.h - 16);
        ctx.restore();

        // 描边：颜色跟着稀有度走，金色/橙色更粗
        ctx.strokeStyle = st.line;
        ctx.lineWidth = (isLegend || isEpic) ? 3.5 : (isHov ? 3 : 2);
        ctx.strokeRect(x0, y0, r.w, r.h);

        // 推荐徽章：右上角金牌，带呼吸光晕，一眼看出三张里该点哪张
        if (i === recIdx && cardExit <= 0) {
          var bw = 86, bh = 24, bx = x0 + r.w - bw - 10, by = y0 + 7;
          ctx.save();
          ctx.shadowColor = 'rgba(255,205,90,0.95)';
          ctx.shadowBlur = 14 + pulse * 16;
          roundRect(bx, by, bw, bh, 8, 'rgba(255,196,72,' + (0.30 + 0.16 * pulse) + ')');
          ctx.restore();
          ctx.strokeStyle = 'rgba(255,228,160,0.95)';
          ctx.lineWidth = 2;
          ctx.strokeRect(bx, by, bw, bh);
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillStyle = 'rgba(255,248,220,1)';
          ctx.font = 'bold 16px sans-serif';
          ctx.fillText('★ 推荐', bx + bw / 2, by + bh / 2);
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        }

        // hover 时斜向扫光
        if (isHov) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x0, y0, r.w, r.h);
          ctx.clip();
          var sweep = ((time * 1.6) % 1);
          var cxs = x0 - r.w + sweep * r.w * 3;
          var lg = ctx.createLinearGradient(cxs, y0, cxs + r.w * 0.5, y0 + r.h);
          lg.addColorStop(0, 'rgba(255,255,255,0)');
          lg.addColorStop(0.5, 'rgba(210,255,245,0.16)');
          lg.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = lg;
          ctx.fillRect(x0, y0, r.w, r.h);
          ctx.restore();
        }

// 底部纹理线
        ctx.strokeStyle = 'rgba(120,220,205,0.08)';
        ctx.lineWidth = 1;
        for (var li = 0; li < 3; li++) {
          var ly = y0 + r.h - 26 - li * 11;
          ctx.beginPath();
          ctx.moveTo(x0 + 22 + li * 34, ly);
          ctx.lineTo(x0 + r.w - 22, ly);
          ctx.stroke();
        }

        // 流派大符号居中做底纹（低透明，不挡字）
        var glyphId = isUltCard ? 'ult' : (u.tag === '融合' ? 'fusion' : (u.global ? 'global' : u.id));
        drawGlyph(glyphId, x0 + r.w / 2, y0 + r.h * 0.47, Math.round(r.w * 0.56),
          isHov ? 0.17 : 0.10,
          st.line);

        // 流派名：居中大字（长名字自动缩字，不溢出卡边）
        ctx.textAlign = 'center';
        var nmSz = Math.round(r.h * 0.115);
        ctx.save();
        ctx.shadowColor = st.glow;
        ctx.shadowBlur = isHov ? 16 : 8;
        ctx.fillStyle = 'rgba(238,255,251,0.99)';
        ctx.font = 'bold ' + nmSz + 'px sans-serif';
        if (ctx.measureText) {
          while (nmSz > 24 && ctx.measureText(u.name).width > r.w - 36) {
            nmSz -= 2;
            ctx.font = 'bold ' + nmSz + 'px sans-serif';
          }
        }
        ctx.fillText(u.name, 0, y0 + r.h * 0.19);
        ctx.restore();

        // 类别
        ctx.font = Math.round(r.h * 0.055) + 'px sans-serif';
        ctx.fillStyle = 'rgba(160,220,215,0.85)';
        ctx.fillText(u.tag, 0, y0 + r.h * 0.285);

        // 推荐理由：金色一行
        if (i === recIdx && cardExit <= 0) {
          ctx.fillStyle = 'rgba(255,222,150,' + (0.85 + 0.15 * pulse) + ')';
          ctx.font = 'bold 18px sans-serif';
          ctx.fillText('★ ' + recNote[i], 0, y0 + r.h * 0.345);
        }

        // 稀有度（左）+ 等级点（右）同一行
        ctx.save();
        ctx.shadowColor = st.glow;
        ctx.shadowBlur = isHov ? 14 : 8;
        ctx.fillStyle = st.hi;
        ctx.font = 'bold 23px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('◆ ' + rar.name, x0 + 22, y0 + r.h * 0.42);
        ctx.restore();
        ctx.textAlign = 'center';
        // 等级点：已点亮的会呼吸发光（终极 / 融合 / 终极强化卡没有等级，不画点）
        for (var d = 0; d < 3 && u.tag !== '终极' && u.tag !== '融合' && u.tag !== '终极强化'; d++) {
          var dx = x0 + r.w - 22 - d * 25, dy = y0 + r.h * 0.42;
          var lit = d < cur;
          if (lit) {
            ctx.save();
            ctx.shadowColor = st.glow;
            ctx.shadowBlur = 12 + pulse * 8;
            ctx.fillStyle = st.hi;
            ctx.beginPath();
            ctx.arc(dx, dy, 8.5, 0, TAU);
            ctx.fill();
            ctx.restore();
          } else if (d === cur && !u.global) {
            // 这一级正要被点亮：空心 + 缓慢脉冲
            ctx.strokeStyle = 'rgba(255,255,255,' + (0.35 + 0.35 * pulse) + ')';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(dx, dy, 8.5, 0, TAU);
            ctx.stroke();
          } else {
            ctx.fillStyle = 'rgba(255,255,255,0.14)';
            ctx.beginPath();
            ctx.arc(dx, dy, 8.5, 0, TAU);
            ctx.fill();
          }
        }

        // 分隔线
        ctx.strokeStyle = 'rgba(140,225,210,0.16)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x0 + 22, y0 + r.h * 0.475);
        ctx.lineTo(x0 + r.w - 22, y0 + r.h * 0.475);
        ctx.stroke();

        // 效果文案：按卡宽自动折行，行数放不下就逐档缩字号
        var descTxt2 = u.desc || (u.levels ? (u.levels[Math.min(cur, u.levels.length - 1)] || '') : '');
        var descMaxW = r.w - 46;
        var descZone = r.h * 0.48 - 46;
        var descSz = 27, descLines = [];
        for (; descSz >= 17; descSz--) {
          descLines = wrapCtx(descTxt2, descSz + 'px sans-serif', descMaxW);
          if (descLines.length * descSz * 1.28 <= descZone) break;
        }
        if (descSz < 17) descSz = 17;
        ctx.fillStyle = 'rgba(218,250,245,0.94)';
        ctx.font = descSz + 'px sans-serif';
        var descLh = descSz * 1.28;
        var descTop = y0 + r.h * 0.505;
        for (var dl = 0; dl < descLines.length; dl++) {
          ctx.fillText(descLines[dl], 0, descTop + dl * descLh + descLh / 2);
        }

        // 融合引导提示：这条流派差几级就能跟「已经 3 级的那条」合成融合
        var fusHintLine = '';
        if (!u.global && !u.overcap) {
          for (var fh2 = 0; fh2 < FUSIONS.length; fh2++) {
            var f2 = FUSIONS[fh2], nmA = '', nmB = '';
            for (var nu2 = 0; nu2 < UPGRADES.length; nu2++) {
              if (UPGRADES[nu2].id === f2.need[0]) nmA = UPGRADES[nu2].name;
              if (UPGRADES[nu2].id === f2.need[1]) nmB = UPGRADES[nu2].name;
            }
            if (u.id === f2.need[1] && lv[f2.need[0]] >= 3 && lv[f2.need[1]] < 3) {
              fusHintLine = '与「' + nmA + '」合成「' + f2.name + '」 ' + lv[f2.need[0]] + '/3 + ' + (lv[f2.need[1]] || 0) + '/3';
              break;
            }
            if (u.id === f2.need[0] && lv[f2.need[1]] >= 3 && lv[f2.need[0]] < 3) {
              fusHintLine = '与「' + nmB + '」合成「' + f2.name + '」 ' + (lv[f2.need[0]] || 0) + '/3 + ' + lv[f2.need[1]] + '/3';
              break;
            }
          }
        }

        // 底部说明行（金色强调 / 灰色普通），折行后贴底居中
        var infoTxt2 = '', infoCol = 'rgba(140,200,195,0.78)', infoBold = false;
        if (isUltCard) {
          infoTxt2 = '每局一次 · 强化当前飞船的终极技';
          infoCol = 'rgba(255,214,140,' + (0.8 + 0.2 * pulse) + ')';
        } else if (nextIsShift) {
          infoTxt2 = '这一级会发生形态质变';
          infoCol = 'rgba(255,214,140,' + (0.85 + 0.15 * pulse) + ')'; infoBold = true;
        } else if (u.tag === '融合') {
          infoTxt2 = '两条流派各 3 级解锁 · 可反复升华';
          infoCol = 'rgba(255,206,112,' + (0.85 + 0.15 * pulse) + ')'; infoBold = true;
        } else if (u.overcap) {
          infoTxt2 = '超载研习 · 等级不封顶，每级全局伤害 +15%';
          infoCol = 'rgba(255,214,140,' + (0.88 + 0.12 * pulse) + ')'; infoBold = true;
        } else if (fusHintLine) {
          infoTxt2 = '融合引导 · ' + fusHintLine;
          infoCol = 'rgba(255,206,112,' + (0.88 + 0.12 * pulse) + ')'; infoBold = true;
        } else if (u.global) {
          infoTxt2 = '通用强化 · 可重复获取，没有上限';
        } else if (cur === 0) {
          infoTxt2 = '新流派 · 点过之后更容易再刷到';
        } else {
          infoTxt2 = '已投资流派 · 强化';
        }
        var iFont = 19, iLines = [];
        for (; iFont >= 14; iFont--) {
          iLines = wrapCtx(infoTxt2, (infoBold ? 'bold ' : '') + iFont + 'px sans-serif', r.w - 40);
          if (iLines.length <= 2) break;
        }
        if (iFont < 14) iFont = 14;
        var iLh = iFont * 1.32;
        var iTop = y0 + r.h - 14 - iLines.length * iLh;
        ctx.fillStyle = infoCol;
        ctx.font = (infoBold ? 'bold ' : '') + iFont + 'px sans-serif';
        for (var il = 0; il < iLines.length && il < 2; il++) {
          ctx.fillText(iLines[il], 0, iTop + il * iLh + iLh / 2);
        }

        // 左上角序号：键盘 1/2/3 也能选
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(150,215,210,' + (isHov ? 0.9 : 0.45) + ')';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText(String(i + 1), x0 + 14, y0 + 20);
        ctx.textAlign = 'center';

        // hover 时右侧给一个发光箭头指引
        if (isHov) {
          var ax = x0 + r.w - 20, ay = y0 + r.h * 0.47;
          ctx.save();
          ctx.shadowColor = 'rgba(180,255,245,0.9)';
          ctx.shadowBlur = 14;
          ctx.strokeStyle = 'rgba(255,255,255,' + (0.7 + 0.3 * pulse) + ')';
          ctx.lineWidth = 5;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(ax - 12, ay - 14);
          ctx.lineTo(ax + 2, ay);
          ctx.lineTo(ax - 12, ay + 14);
          ctx.stroke();
          ctx.restore();
        }        // 被选中：白闪
        if (isPick) {
          var pk = clamp(pickFx.t / 0.2, 0, 1);
          ctx.fillStyle = 'rgba(255,255,255,' + (0.5 * (1 - pk)) + ')';
          ctx.fillRect(x0, y0, r.w, r.h);
        }

        ctx.restore();
      }

      // 底部提示：脉冲
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(150,215,210,' + (0.45 + 0.35 * pulse) + ')';
      ctx.font = '20px sans-serif';
      ctx.fillText(cardExit > 0 ? '' : '移动鼠标高亮 · 点击卡片选择（键盘 1 / 2 / 3）', W / 2, H - 16);
    }

    /* ---------------- 遮罩层 ---------------- */
    /* ================= 局外界面（照《向僵尸开炮》分区） =================
     * 顶部货币条 → 内容页 → 底部五栏导航。
     * 页：fight 主界面 · stage 关卡选择 · equip 装备 · tech 科技 · ship 飞船 · shop 商店
     * 位置规则：顶部条永远最上，五栏永远最下，主操作按钮永远在中下偏右
     * ---------------------------------------------------------------- */
    var NAV_ITEMS = ['装备', '科技', '战斗', '飞船', '任务', '商店'];
    var NAV_PAGES = ['equip', 'tech', 'fight', 'ship', 'task', 'shop'];
    var homeTab = 'fight';
    var lastHomeTab = 'fight';     // 只用于「切到装备/机库时」给一次战力音效/闪光
    var shipPowerFlash = 0;
    var shownPower = null;         // 上一次显示的综合战力；用来计算 +N 战力
    var powerToast = { t: 0, txt: '', col: '' };
    var stageTab = 0;        // 关卡页子 tab：0 普通 / 1 精英

    function topBarH() { return H * 0.078; }
    function navH() { return H * 0.094; }
    function navRect(i) {
      var w = W / NAV_ITEMS.length;
      return { x: i * w, y: H - navH(), w: w, h: navH() };
    }
    function navAt(x, y) {
      if (y < H - navH()) return -1;
      return Math.max(0, Math.min(NAV_ITEMS.length - 1, Math.floor(x / (W / NAV_ITEMS.length))));
    }
    function inRect(r, x, y) { return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h; }

    /* ---------------- 局外 UI 通用件 ----------------
     * 六个局外页原来是「一块纯色 + 一行灰字」，翻页时整屏发空。
     * 这里抽四件套：面板 / 角标 / 章节头 / 分段进度 / 按钮，
     * 每页只调一次，厚度、描边、光感就统一了。
     * -------------------------------------------------- */
    // 面板：竖向微渐变 + 上沿内高光 + 可选描边。o={tint,top,bot,line,stroke,lw}
    function uiPanel(r, rad, o) {
      o = o || {};
      var t = o.tint || '36,92,102';
      var g = ctx.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
      g.addColorStop(0, 'rgba(' + t + ',' + (o.top != null ? o.top : 0.34) + ')');
      g.addColorStop(1, 'rgba(' + t + ',' + (o.bot != null ? o.bot : 0.10) + ')');
      roundRect(r.x, r.y, r.w, r.h, rad, g);
      ctx.fillStyle = 'rgba(205,255,248,' + (o.line != null ? o.line : 0.10) + ')';
      ctx.fillRect(r.x + rad, r.y + 1, r.w - rad * 2, 2);
      if (o.stroke) {
        ctx.strokeStyle = o.stroke;
        ctx.lineWidth = o.lw || 2;
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      }
      return g;
    }
    // 四角括号：只画四个 L 角，用来给「要点的东西」加一层聚光
    function uiCorners(r, col, len, lw) {
      len = len || Math.min(r.w, r.h) * 0.22;
      lw = lw || 3;
      ctx.strokeStyle = col || 'rgba(150,245,225,0.85)';
      ctx.lineWidth = lw;
      var cx = [r.x, r.x + r.w, r.x, r.x + r.w], cy = [r.y, r.y, r.y + r.h, r.y + r.h];
      var sx = [1, -1, 1, -1], sy = [1, 1, -1, -1];
      for (var i = 0; i < 4; i++) {
        ctx.beginPath();
        ctx.moveTo(cx[i] + sx[i] * len, cy[i]);
        ctx.lineTo(cx[i], cy[i]);
        ctx.lineTo(cx[i], cy[i] + sy[i] * len);
        ctx.stroke();
      }
    }
    // 章节头：两端渐隐细线 + 中间标题（取代原来那行小灰字）
    function uiHead(txt, y, o) {
      o = o || {};
      var col = o.col || 'rgba(196,246,238,0.94)';
      var fs = o.fs || 22;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = 'bold ' + fs + 'px sans-serif';
      var tw = ctx.measureText(txt).width;
      var hg = tw / 2 + 30, ln = W * 0.13;
      var lgL = ctx.createLinearGradient(W / 2 - hg - ln, 0, W / 2 - hg, 0);
      lgL.addColorStop(0, 'rgba(110,215,200,0)');
      lgL.addColorStop(1, 'rgba(110,215,200,0.50)');
      var lgR = ctx.createLinearGradient(W / 2 + hg + ln, 0, W / 2 + hg, 0);
      lgR.addColorStop(0, 'rgba(110,215,200,0)');
      lgR.addColorStop(1, 'rgba(110,215,200,0.50)');
      ctx.lineWidth = 2;
      ctx.strokeStyle = lgL;
      ctx.beginPath(); ctx.moveTo(W / 2 - hg - ln, y); ctx.lineTo(W / 2 - hg, y); ctx.stroke();
      ctx.strokeStyle = lgR;
      ctx.beginPath(); ctx.moveTo(W / 2 + hg + ln, y); ctx.lineTo(W / 2 + hg, y); ctx.stroke();
      // 标题两端各一枚小菱形
      for (var s = -1; s <= 1; s += 2) {
        var dx2 = W / 2 + s * (hg + 7), r2 = 5;
        ctx.fillStyle = o.dia || 'rgba(255,214,140,0.85)';
        ctx.beginPath();
        ctx.moveTo(dx2, y - r2); ctx.lineTo(dx2 + r2, y);
        ctx.lineTo(dx2, y + r2); ctx.lineTo(dx2 - r2, y);
        ctx.closePath(); ctx.fill();
      }
      ctx.fillStyle = col;
      ctx.fillText(txt, W / 2, y);
      if (o.sub) {
        ctx.font = '18px sans-serif';
        ctx.fillStyle = 'rgba(150,200,196,0.72)';
        ctx.fillText(o.sub, W / 2, y + fs * 0.95);
      }
    }
    // 分段进度：n 段小胶囊，已点亮的那几段带一层外光
    function uiSegBar(x, y, n, cur, segW, segH, col) {
      for (var i = 0; i < n; i++) {
        var on = i < cur;
        var sx2 = x + i * (segW + 8);
        if (on) {
          ctx.fillStyle = col || 'rgba(120,255,225,0.95)';
          roundRect(sx2, y, segW, segH, segH / 2, ctx.fillStyle);
          ctx.fillStyle = 'rgba(255,255,255,0.55)';
          ctx.fillRect(sx2 + 3, y + 1, segW - 6, 1);
        } else {
          ctx.fillStyle = 'rgba(16,40,48,0.85)';
          roundRect(sx2, y, segW, segH, segH / 2, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(110,175,170,0.40)';
          ctx.lineWidth = 1;
          ctx.strokeRect(sx2, y, segW, segH);
        }
      }
    }
    // 连续进度条：底槽 + 渐变填充 + 尾部亮点
    function uiBar(r, pct, o) {
      o = o || {};
      ctx.fillStyle = 'rgba(10,26,32,0.90)';
      roundRect(r.x, r.y, r.w, r.h, r.h / 2, ctx.fillStyle);
      var p = Math.max(0, Math.min(1, pct));
      if (p <= 0) return;
      var g = ctx.createLinearGradient(r.x, 0, r.x + r.w, 0);
      g.addColorStop(0, o.c1 || 'rgba(70,200,180,0.85)');
      g.addColorStop(1, o.c2 || 'rgba(160,255,230,0.95)');
      roundRect(r.x, r.y, Math.max(r.h, r.w * p), r.h, r.h / 2, g);
      if (o.tip !== false) {
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.beginPath();
        ctx.arc(r.x + Math.max(r.h, r.w * p) - r.h / 2, r.y + r.h / 2, r.h * 0.55, 0, TAU);
        ctx.fill();
      }
    }
    // 按钮：底渐变 + 顶部高光 + 金边（o={tone:'gold'|'cyan'|'off', hot, label2})
    function uiBtn(r, label, o) {
      o = o || {};
      var tone = o.tone || 'cyan';
      var c = tone === 'gold' ? ['255,206,120', '190,128,40']
        : (tone === 'off' ? ['120,140,150', '60,74,84'] : ['90,230,205', '26,120,116']);
      var g = ctx.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
      g.addColorStop(0, 'rgba(' + c[0] + ',0.42)');
      g.addColorStop(0.5, 'rgba(' + c[1] + ',0.30)');
      g.addColorStop(1, 'rgba(' + c[1] + ',0.16)');
      roundRect(r.x, r.y, r.w, r.h, 12, g);
      ctx.fillStyle = 'rgba(255,255,255,' + (tone === 'off' ? 0.06 : 0.14) + ')';
      ctx.fillRect(r.x + 12, r.y + 1, r.w - 24, 2);
      ctx.strokeStyle = tone === 'gold' ? 'rgba(255,224,160,' + (o.hot ? 1 : 0.80) + ')'
        : (tone === 'off' ? 'rgba(120,150,155,0.35)' : 'rgba(130,245,225,0.72)');
      ctx.lineWidth = o.hot ? 3 : 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = tone === 'off' ? 'rgba(150,175,180,0.75)'
        : (tone === 'gold' ? 'rgba(255,244,214,1)' : 'rgba(205,255,244,1)');
      ctx.font = 'bold ' + (o.fs || 26) + 'px sans-serif';
      ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2 - (o.sub ? 8 : 0));
      if (o.sub) {
        ctx.font = '18px sans-serif';
        ctx.fillStyle = tone === 'off' ? 'rgba(140,165,170,0.7)' : 'rgba(230,255,250,0.78)';
        ctx.fillText(o.sub, r.x + r.w / 2, r.y + r.h / 2 + (o.fs || 26) * 0.62);
      }
    }
    // 舰体缩略图：先用现成的 art/ship_*.png，没加载好退回三角
    var SUPER_ART = { 5: 5, 6: 6, 7: 7 };    // 三艘碎片舰各有专属立绘，不再借常规船
    function uiShipThumb(idx, cx, cy, ph, maxW) {
      var ai = SUPER_ART.hasOwnProperty(idx) ? SUPER_ART[idx] : idx;
      var a = SHIP_ART[ai];
      if (a) ensureShipArt(a);
      if (a && a.ok && a.el && a.el.width) {
        var h = ph, asp = a.el.width / a.el.height, w = h * asp;
        // 横向再卡一道：长条船立绘会横穿到右边的文字上
        if (maxW && w > maxW) { w = maxW; h = maxW / asp; }
        ctx.drawImage(a.el, cx - w / 2, cy - h / 2, w, h);
        return true;
      }
      var g = ctx.createLinearGradient(cx, cy - ph / 2, cx, cy + ph / 2);
      g.addColorStop(0, 'rgba(160,225,235,0.60)');
      g.addColorStop(1, 'rgba(80,140,155,0.35)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(cx, cy - ph * 0.5); ctx.lineTo(cx + ph * 0.26, cy + ph * 0.44);
      ctx.lineTo(cx, cy + ph * 0.22); ctx.lineTo(cx - ph * 0.26, cy + ph * 0.44);
      ctx.closePath(); ctx.fill();
      return false;
    }

    /* ---------------- 向僵尸开炮那套皮：米黄纸面 + 金属边 + 厚胶囊按钮 ----------------
     * 那边的主界面/升级/商店页共用一个视觉语言：
     *   1) 卡面是暖米黄纸，外圈一圈深色金属边，内侧还有一条白色高光
     *   2) 按钮是厚胶囊，绿=可操作、金=主操作，白字带深色描边
     *   3) 标题是一条橙色缎带，两头带尖角
     *   4) 图标都装在小方牌里，右上角红点报数
     * 这套只给局外六页用，局内战斗 HUD 不动。
     * -------------------------------------------------------------------------- */
    var ZS = {
      ink: 'rgba(234,252,247,0.98)',      // 卡面主文字（还是深海那套亮青白）
      ink2: 'rgba(168,214,210,0.92)',
      ink3: 'rgba(140,182,180,0.80)',
      c1: 'rgba(40,92,102,0.60)',
      c2: 'rgba(12,32,40,0.62)',
      edge: 'rgba(28,16,8,0.85)'
    };
    // 卡面：深青铁板 + 一圈暖金细边。排布学《向僵尸开炮》，颜色仍归深海
    function zsCard(r, rad, o) {
      o = o || {};
      // 外扩一圈暗边，先做出「金属厚度」
      ctx.fillStyle = o.edge || 'rgba(10,6,3,0.55)';
      roundRect(r.x - 2, r.y - 2, r.w + 4, r.h + 5, rad + 2, ctx.fillStyle);
      var g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
      g.addColorStop(0, o.c1 || ZS.c1);
      g.addColorStop(1, o.c2 || ZS.c2);
      roundRect(r.x, r.y, r.w, r.h, rad, g);
      // 上沿金线 + 下沿暗影：这两条是「金属边框」的全部观感
      ctx.fillStyle = 'rgba(255,206,138,0.60)';
      ctx.fillRect(r.x + rad, r.y + 1, r.w - rad * 2, 2);
      ctx.fillStyle = 'rgba(2,10,14,0.35)';
      ctx.fillRect(r.x + rad, r.y + r.h - 3, r.w - rad * 2, 2);
      ctx.strokeStyle = o.stroke || 'rgba(255,196,120,0.42)';
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
    // 带描边的字：纸面和按钮上都靠这个把文字「压」出来
    function zsText(txt, x, y, o) {
      o = o || {};
      ctx.font = (o.font || 'bold 24px sans-serif');
      ctx.textAlign = o.align || 'center';
      ctx.textBaseline = o.base || 'middle';
      if (o.stroke !== false) {
        ctx.lineWidth = o.lw || 4;
        ctx.strokeStyle = o.strokeCol || 'rgba(52,32,12,0.60)';
        ctx.strokeText(txt, x, y);
      }
      ctx.fillStyle = o.col || '#FFFDF2';
      ctx.fillText(txt, x, y);
    }
    // 厚胶囊按钮：tone = green / gold / blue / gray
    function zsBtn(r, label, o) {
      o = o || {};
      var tone = o.tone || 'green';
      var pal = {
        green: ['#8ED84C', '#4C9A22', '#2F6A14'],
        gold: ['#FFD75E', '#E29A1C', '#8E5606'],
        blue: ['#6EC8F2', '#2C86BC', '#124A6C'],
        gray: ['#A8C0C8', '#5E7C88', '#2E4A54']
      }[tone] || ['#8ED84C', '#4C9A22', '#2F6A14'];
      var rad = o.rad != null ? o.rad : r.h / 2;
      // 底部厚度 + 投影
      ctx.fillStyle = 'rgba(12,8,4,0.42)';
      roundRect(r.x, r.y + 6, r.w, r.h, rad, ctx.fillStyle);
      ctx.fillStyle = pal[2];
      roundRect(r.x, r.y + 2, r.w, r.h, rad, ctx.fillStyle);
      var g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
      g.addColorStop(0, pal[0]);
      g.addColorStop(0.55, pal[1]);
      g.addColorStop(1, pal[1]);
      roundRect(r.x, r.y, r.w, r.h, rad, g);
      // 顶部亮条：一条能把塑料感压下去的白光
      ctx.fillStyle = 'rgba(255,255,255,0.32)';
      roundRect(r.x + rad * 0.9, r.y + 3, r.w - rad * 1.8, r.h * 0.20, r.h * 0.10, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      zsText(label, r.x + r.w / 2, r.y + r.h / 2 - (o.sub ? r.h * 0.12 : 0), {
        font: 'bold ' + (o.fs || Math.round(r.h * 0.46)) + 'px sans-serif',
        col: o.col || '#FFFDF2', lw: o.lw || 4, strokeCol: 'rgba(40,24,8,0.55)'
      });
      if (o.sub) {
        zsText(o.sub, r.x + r.w / 2, r.y + r.h * 0.76, {
          font: Math.round(r.h * 0.26) + 'px sans-serif', col: 'rgba(255,252,240,0.92)', lw: 3
        });
      }
    }
    // 橙色缎带标题：两头尖角 + 中间压一道暗纹
    function zsRibbon(txt, y, o) {
      o = o || {};
      var fs = o.fs || 26;
      ctx.font = 'bold ' + fs + 'px sans-serif';
      var tw = ctx.measureText(txt).width;
      var w = Math.max(o.w || 0, tw + fs * 2.2);
      var h = fs * 1.75, x = W / 2 - w / 2, tail = fs * 0.7;
      // 尖角
      ctx.fillStyle = 'rgba(150,58,18,0.95)';
      ctx.beginPath();
      ctx.moveTo(x - tail, y - h / 2 - 3); ctx.lineTo(x + 8, y - h / 2 - 3);
      ctx.lineTo(x + 8, y + h / 2 + 3); ctx.lineTo(x - tail, y + h / 2 + 3);
      ctx.lineTo(x - tail + fs * 0.3, y);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = 'rgba(150,58,18,0.95)';
      ctx.beginPath();
      ctx.moveTo(x + w + tail, y - h / 2 - 3); ctx.lineTo(x + w - 8, y - h / 2 - 3);
      ctx.lineTo(x + w - 8, y + h / 2 + 3); ctx.lineTo(x + w + tail, y + h / 2 + 3);
      ctx.lineTo(x + w + tail - fs * 0.3, y);
      ctx.closePath(); ctx.fill();
      // 主体
      var g = ctx.createLinearGradient(0, y - h / 2, 0, y + h / 2);
      g.addColorStop(0, '#FFB24A');
      g.addColorStop(0.5, '#F08519');
      g.addColorStop(1, '#C25A0C');
      roundRect(x, y - h / 2, w, h, fs * 0.34, g);
      ctx.fillStyle = 'rgba(255,255,255,0.42)';
      roundRect(x + 8, y - h / 2 + 3, w - 16, h * 0.26, fs * 0.12, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(90,38,6,0.80)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y - h / 2, w, h);
      zsText(txt, W / 2, y + 1, { font: 'bold ' + fs + 'px sans-serif', col: '#FFF8E4', lw: 5, strokeCol: 'rgba(94,40,6,0.85)' });
      return { x: x, y: y - h / 2, w: w, h: h };
    }
    // 小方牌：图标 + 立体底，用来替代原来的纯文字标签
    function zsChip(r, glyph, col, o) {
      o = o || {};
      if (o.dim) ctx.globalAlpha = 0.48;
      var g = ctx.createLinearGradient(0, r.y, 0, r.y + r.h);
      g.addColorStop(0, 'rgba(' + col + ',0.95)');
      g.addColorStop(1, 'rgba(' + col + ',0.55)');
      roundRect(r.x, r.y, r.w, r.h, o.rad != null ? o.rad : r.h * 0.24, g);
      ctx.strokeStyle = 'rgba(40,26,10,0.55)';
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      roundRect(r.x + r.w * 0.16, r.y + 2, r.w * 0.68, r.h * 0.24, r.h * 0.12, ctx.fillStyle);
      if (glyph) {
        zsText(glyph, r.x + r.w / 2, r.y + r.h / 2, {
          font: 'bold ' + Math.round(r.h * (o.gs || 0.52)) + 'px sans-serif', col: '#FFFCF0', lw: 3
        });
      }
      if (o.dim) ctx.globalAlpha = 1;
    }
    // 红点报数：导航和页签上挂「有几件事能做」
    function zsBadge(x, y, n, r) {
      r = r || 11;
      ctx.fillStyle = '#E2453A';
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
      if (n != null) {
        zsText(String(n), x, y + 1, { font: 'bold ' + Math.round(r * 1.05) + 'px sans-serif', col: '#FFFDF5', lw: 2 });
      }
    }
    // 主页照《向僵尸开炮》的排法：缎带标题 → 普通/精英两个页签 → 大框关卡图（两侧箭头）→
    // 三枚小信息牌 → 金色开始按钮 + 旁边一颗小pill → 底部副本入口
    // 横屏内容区：顶栏之下、底部导航之上（ch = 可用高度）
    function homeCT() { return topBarH(); }
    function homeCH() { return H - navH() - topBarH(); }
    // 主页（横屏版）：标题缎带居中在顶栏下 → 双栏：左边大展示框 + 三枚奖励牌，
    // 右边金色开始按钮 / 切无尽 / 福利 / 装备副本入口
    function stageBigRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 44, y: ct + ch * 0.200, w: 552, h: ch * 0.515 };
    }
    function stageArrowRect(dir) {
      var b = stageBigRect(), w = 66, h = 66;
      return { dir: dir, x: dir < 0 ? b.x + 8 : b.x + b.w - 8 - w, y: b.y + b.h * 0.34, w: w, h: h };
    }
    // 普通 / 精英 两个页签（点精英直接翻到关卡页的精英 tab）
    function fightTabRect(i) {
      var ct = homeCT(), ch = homeCH();
      var w = 172, h = Math.round(ch * 0.062);
      return { x: W / 2 - w - 9 + i * (w + 18), y: ct + ch * 0.125, w: w, h: h };
    }
    function stageTitleRect() {
      var ct = homeCT(), ch = homeCH();
      var w = 420, h = Math.round(ch * 0.062);
      return { x: (W - w) / 2, y: ct + ch * 0.03, w: w, h: h };
    }
    function rewardSlotRect(i) {
      var ct = homeCT(), ch = homeCH();
      var b = stageBigRect();
      var gap = 14, w = (b.w - gap * 2) / 3, h = ch * 0.098;
      return { x: b.x + i * (w + gap), y: b.y + b.h + ch * 0.022, w: w, h: h };
    }
    function fightGoRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 620, y: stageBigRect().y, w: 432, h: ch * 0.18 };
    }
    function fightEndlessRect() {
      var g = fightGoRect(), ch = homeCH(), h = ch * 0.092;
      return { x: 620, y: g.y + g.h + ch * 0.024, w: 206, h: h };
    }
    // 主页的副本入口（原来只在关卡页第 4 个 tab 里，玩家根本找不到）
    function fightDungeonRect() {
      var e = fightEndlessRect(), ch = homeCH();
      return { x: 620, y: e.y + e.h + ch * 0.03, w: 432, h: ch * 0.27 };
    }
    // 主页「福利」小按钮：跟切无尽同一行、右手边
    function fightGiftRect() {
      var e = fightEndlessRect();
      return { x: 620 + 226, y: e.y, w: 206, h: e.h };
    }

    /* ---------------- 关卡选择（横屏：顶部 4 页签 → 7×3 关卡格 → 章奖励条 / 详情 / 出击） ---------------- */
    function stageTabRect(i) {
      var ct = homeCT(), ch = homeCH();
      var w = (W - 80) / 4;
      return { x: 40 + i * w, y: ct + ch * 0.012, w: w, h: ch * 0.078 };
    }
    // 副本页：装备副本 4 个大关（一行 4 格）
    function dgEqCellRect(i) {
      var ct = homeCT(), ch = homeCH(), gapX = 22;
      var w = (W - 80 - gapX * 3) / 4, h = ch * 0.38;
      return { x: 40 + i * (w + gapX), y: ct + ch * 0.125, w: w, h: h };
    }
    function stageCellRect(i) {
      var ct = homeCT(), ch = homeCH();
      var cols = 7, gapX = 12, gapY = 10;
      var w = (W - 80 - gapX * (cols - 1)) / cols;
      var h = ch * 0.175;
      return {
        x: 40 + (i % cols) * (w + gapX),
        y: ct + ch * 0.115 + Math.floor(i / cols) * (h + gapY),
        w: w, h: h
      };
    }
    function stageDetailRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.805, w: 730, h: ch * 0.088 };
    }
    function stageGoRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 782, y: ct + ch * 0.690, w: 258, h: ch * 0.203 };
    }
    // 章节奖励条：夹在关卡网格和底部详情之间
    function chapStripRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.690, w: 730, h: ch * 0.095 };
    }
    function chapClaimRect() {
      var r = chapStripRect();
      return { x: r.x + r.w - 150, y: r.y + 6, w: 140, h: r.h - 12 };
    }

    /* ---------------- 装备：左立绘 / 右六槽 / 下背包 ---------------- */
    // 六个部位的图标（纯手绘线条，尺寸 s = 半宽）
    function drawEqGlyph(slot, cx, cy, s, col) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.strokeStyle = col; ctx.fillStyle = col;
      ctx.lineWidth = Math.max(1.8, s * 0.14);
      if (slot === 0) {                        // 炮口：炮管 + 口焰三角
        ctx.fillRect(-s * 0.17, -s * 0.7, s * 0.34, s * 1.05);
        ctx.beginPath();
        ctx.moveTo(-s * 0.42, s * 0.34);
        ctx.lineTo(s * 0.42, s * 0.34);
        ctx.lineTo(0, s * 0.92);
        ctx.closePath();
        ctx.globalAlpha = 0.55; ctx.fill(); ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(0, -s * 0.7, s * 0.14, 0, TAU);
        ctx.stroke();
      } else if (slot === 1) {                 // 外壳：盾
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.82);
        ctx.lineTo(s * 0.66, -s * 0.44);
        ctx.quadraticCurveTo(s * 0.58, s * 0.48, 0, s * 0.86);
        ctx.quadraticCurveTo(-s * 0.58, s * 0.48, -s * 0.66, -s * 0.44);
        ctx.closePath();
        ctx.stroke();
        ctx.globalAlpha = 0.28; ctx.fill(); ctx.globalAlpha = 1;
        // 盾上一道竖脊
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.62); ctx.lineTo(0, s * 0.62);
        ctx.stroke();
      } else if (slot === 2) {                 // 齿轮：八齿 + 内外圈
        for (var g8 = 0; g8 < 8; g8++) {
          ctx.save(); ctx.rotate(g8 * TAU / 8);
          ctx.fillRect(-s * 0.11, -s * 0.84, s * 0.22, s * 0.24);
          ctx.restore();
        }
        ctx.beginPath(); ctx.arc(0, 0, s * 0.6, 0, TAU); ctx.stroke();
        ctx.beginPath(); ctx.arc(0, 0, s * 0.22, 0, TAU); ctx.stroke();
      } else if (slot === 3) {                 // 透镜：菱形 + 芯
        ctx.beginPath();
        ctx.moveTo(0, -s * 0.86);
        ctx.lineTo(s * 0.5, 0);
        ctx.lineTo(0, s * 0.86);
        ctx.lineTo(-s * 0.5, 0);
        ctx.closePath();
        ctx.stroke();
        ctx.beginPath(); ctx.arc(0, 0, s * 0.24, 0, TAU); ctx.fill();
      } else if (slot === 4) {                 // 线圈：三层椭圆 + 中轴
        for (var c4 = 3; c4 >= 1; c4--) {
          ctx.beginPath();
          ctx.ellipse(0, 0, s * (0.24 + c4 * 0.2), s * (0.86 - c4 * 0.12), 0, 0, TAU);
          ctx.stroke();
        }
        ctx.fillRect(-s * 0.09, -s * 0.86, s * 0.18, s * 1.72);
      } else {                                 // 尾鳍：三片扇鳍
        for (var f3 = -1; f3 <= 1; f3++) {
          ctx.save(); ctx.rotate(f3 * 0.58);
          ctx.beginPath();
          ctx.moveTo(0, s * 0.3);
          ctx.quadraticCurveTo(s * 0.52, -s * 0.24, s * 0.1, -s * 0.92);
          ctx.quadraticCurveTo(-s * 0.22, -s * 0.36, 0, s * 0.3);
          ctx.closePath();
          ctx.stroke();
          ctx.globalAlpha = 0.26; ctx.fill(); ctx.globalAlpha = 1;
          ctx.restore();
        }
      }
      ctx.restore();
    }

    /* ---- 装备页（横屏）：左列战机立绘 + 战力牌 + 机体强化 + 一键按钮，右列六部位槽 + 洗练对比 + 背包 ---- */
    function artRect() {
      return { x: 16, y: homeCT() + 44, w: 368, h: homeCH() - 150 };
    }
    // 装备页战机顶上：综合战力牌
    function powerBadgeRect() {
      var ar = artRect();
      return { x: ar.x, y: homeCT() + 6, w: ar.w, h: 32 };
    }
    function drawPowerBadge() {
      var r = powerBadgeRect();
      var pw = shipPowerOf(meta.ship);
      zsCard(r, 10, {
        c1: 'rgba(16,42,54,0.96)', c2: 'rgba(5,15,23,0.95)',
        stroke: 'rgba(255,214,130,0.62)'
      });
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(160,232,220,0.82)';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('综合战力', r.x + 14, r.y + r.h * 0.52);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(255,240,190,0.99)';
      ctx.font = 'bold ' + Math.round(30 + shipPowerFlash * 5) + 'px sans-serif';
      ctx.fillText(fmtPower(pw), r.x + r.w - 12, r.y + r.h * 0.52);
      ctx.textAlign = 'left';
    }
    // 右栏纵向缩放：16:9 满尺，20:9 窄屏按可用高度收一点，保证 6 槽+洗练+12 格背包不被底栏压住
    function eqK() { return Math.max(0.70, Math.min(1, (H - navH() - homeCT() - 12) / 478)); }
    function equipSlotRect(i) {
      var k = eqK(), h = 42 * k, gap = 4 * k;
      return { x: 400, y: homeCT() + 4 + i * (h + gap), w: 664, h: h };
    }
    // 每一格最右侧的锁按钮
    function eqLockRect(i) {
      var r = equipSlotRect(i);
      return { x: r.x + r.w - 56, y: r.y + 3, w: 50, h: r.h - 6 };
    }
    // 锁按钮左边：这件装备的升级按钮（显示 Lv 与升级价）
    function eqUpRect(i) {
      var r = equipSlotRect(i);
      return { x: r.x + r.w - 56 - 88, y: r.y + 3, w: 84, h: r.h - 6 };
    }
    function eqDetailRect() {
      var k = eqK(), last = equipSlotRect(5);
      return { x: 400, y: last.y + last.h + 2, w: 664, h: 34 * k };
    }
    // 洗练结果的两个按钮：保留原属性 / 采用新属性
    function eqKeepRect() {
      var d = eqDetailRect();
      return { x: d.x, y: d.y + d.h + 4, w: 322, h: 30 * eqK() };
    }
    function eqTakeRect() {
      var k = eqKeepRect();
      return { x: 742, y: k.y, w: 322, h: k.h };
    }
    function eqBagRect(i) {
      var k = eqK(), cols = 6, gap = 8;
      var kp = eqKeepRect();
      var y0 = kp.y + kp.h + 6 + 10 * k;
      var w = (664 - gap * (cols - 1)) / cols, h = 46 * k + 6;
      return {
        x: 400 + (i % cols) * (w + gap),
        y: y0 + Math.floor(i / cols) * (h + 3),
        w: w, h: h
      };
    }
    function eqOneKeyRect() {
      return { x: 16, y: H - navH() - 52, w: 178, h: 46 };
    }
    // 「一键最优」：把每个部位最强的穿上，省得一格格比数字
    function eqBestRect() {
      var k = eqOneKeyRect();
      return { x: 206, y: k.y, w: 178, h: 46 };
    }
    // 背包格右上角那颗「分解」按钮（点了还要再确认一次，不能一碰就没）
    function eqScrapRect(i) {
      var r = eqBagRect(i), k = eqK();
      return { x: r.x + r.w - 46, y: r.y + 2, w: 42, h: Math.max(15, 16 * k) };
    }

    // 左栏「机体强化」条：紧贴在立绘框下面
    function shipUpBarRect() {
      var a = artRect();
      var lk3 = Math.max(0.62, Math.min(1, a.h / 396));
      return { x: a.x, y: a.y + a.h + 4, w: a.w, h: Math.round(18 + 14 * lk3) };
    }
    // 分解确认浮层
    function scrapBoxRect() { return { x: 250, y: H * 0.26, w: 580, h: 190 }; }
    function scrapYesRect() { return { x: 290, y: H * 0.26 + 112, w: 250, h: 48 }; }
    function scrapNoRect() { return { x: 590, y: H * 0.26 + 112, w: 250, h: 48 }; }

    /* ---------------- 科技：五行科技 + 挂件 + 核心 ---------------- */
    // 科技页（横屏）：五行科技 + 挂件/核心 + 战绩三卡 + 两个入口，全部按内容区高度排
    function techRect(i) {
      var ct = homeCT(), ch = homeCH();
      var h = ch * 0.088, gap = ch * 0.010;
      return { x: 40, y: ct + ch * 0.105 + i * (h + gap), w: W - 80, h: h };
    }
    function gearRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.60, w: W - 80, h: ch * 0.068 };
    }
    function coreRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.678, w: W - 80, h: ch * 0.068 };
    }
    function techStatRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.768, w: W - 80, h: ch * 0.105 };
    }
    function codexEntryRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.892, w: (W - 80) * 0.49, h: ch * 0.095 };
    }
    // 科技页右下：资源退回入口（和技能图鉴并排）
    function recycleEntryRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40 + (W - 80) * 0.51, y: ct + ch * 0.892, w: (W - 80) * 0.49, h: ch * 0.095 };
    }
    /* ---- 资源退回页：一行一项，退 80% ---- */
    function recycleBackRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.015, w: 150, h: ch * 0.068 };
    }
    function recycleRowRect(i) {
      var ct = homeCT(), ch = homeCH();
      var cols = 2, gapX = 20, gapY = ch * 0.010;
      var w = (W - 80 - gapX) / 2;
      var n = Math.max(2, recycleItems().length), rows = Math.ceil(n / cols);
      var h = (ch * 0.830 - (rows - 1) * gapY) / rows;
      return {
        x: 40 + (i % cols) * (w + gapX),
        y: ct + ch * 0.155 + Math.floor(i / cols) * (h + gapY),
        w: w, h: h
      };
    }

    /* ---------------- 飞船：五张卡 ---------------- */
    // 常规船：5 艘，卡片压到 0.062H 高，给顶部的典藏舰让出位置
    // 机库（横屏）：典藏舰三格置顶 → 常规舰五横排 → 装备等级一行六格 → 特性/等级说明
    function shipCardRect(i) {
      var ct = homeCT(), ch = homeCH();
      var h = ch * 0.088, gap = ch * 0.008;
      return { x: 40, y: ct + ch * 0.255 + i * (h + gap), w: W - 80, h: h };
    }
    // 典藏舰：顶部三格（两艘 100 碎片 + 一艘 300 碎片）
    function superCardRect(k) {
      var ct = homeCT(), ch = homeCH(), gapX = 14;
      var w = (W - 80 - gapX * 2) / 3, h = ch * 0.155;
      return { x: 40 + k * (w + gapX), y: ct + ch * 0.075, w: w, h: h };
    }
    function superCardAt(x, y) {
      var list = superShips();
      for (var k = 0; k < list.length; k++) {
        if (inRect(superCardRect(k), x, y)) return list[k];
      }
      return -1;
    }
    // 战机页的装备等级格：2 行 × 3 列，点一下就升一级
    function shipEqRect(i) {
      var ct = homeCT(), ch = homeCH(), cols = 6, gapX = 9;
      var w = (W - 80 - gapX * (cols - 1)) / cols, h = ch * 0.085;
      return {
        x: 40 + (i % cols) * (w + gapX),
        y: ct + ch * 0.775 + Math.floor(i / cols) * (h + 8),
        w: w, h: h
      };
    }
    function shipCardAt(x, y) {
      for (var i = 0; i < SHIPS.length; i++) {
        if (SHIPS[i].frag) continue;          // 典藏舰不在这一列
        if (inRect(shipCardRect(i), x, y)) return i;
      }
      return -1;
    }
    // 飞船强化条：挂在装备页机体面板下沿。飞船页只负责切换，养船统一在这一页做

    /* ---------------- 商店（补给站，接广告位前先做信息与占位） ---------------- */
    function shopItemRect(i) {
      var w = W * 0.90, h = H * 0.104, gap = H * 0.016;
      return { x: W * 0.05, y: H * 0.145 + i * (h + gap), w: w, h: h };
    }

    /* ================= 顶部货币条 ================= */
    function renderTopBar() {
      var th = topBarH();
      // 顶栏：深木色压一层渐变，底边一条金线
      var tg = ctx.createLinearGradient(0, 0, 0, th);
      tg.addColorStop(0, 'rgba(48,30,14,0.96)');
      tg.addColorStop(1, 'rgba(24,15,7,0.96)');
      ctx.fillStyle = tg;
      ctx.fillRect(0, 0, W, th);
      ctx.fillStyle = 'rgba(255,199,110,0.42)';
      ctx.fillRect(0, th - 3, W, 2);
      ctx.fillStyle = 'rgba(255,232,186,0.25)';
      ctx.fillRect(0, th - 1, W, 1);

      // 左：圆头像 + 等级徽章
      var cleared = Math.max(0, Math.min(MAX_STAGE,
        Math.max(meta.clearMax || 0, (meta.bestStage || 1) - 1)));
      var ax = W * 0.030, ay = th / 2, ar = Math.min(th * 0.54, W * 0.058);
      ctx.fillStyle = 'rgba(255,210,130,0.16)';
      ctx.beginPath(); ctx.arc(ax + ar, ay, ar + 5, 0, TAU); ctx.fill();
      ctx.beginPath(); ctx.arc(ax + ar, ay, ar, 0, TAU);
      ctx.fillStyle = 'rgba(58,156,140,0.85)';
      ctx.fill();
      ctx.strokeStyle = '#F5C264';
      ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(ax + ar, ay, ar, 0, TAU); ctx.stroke();
      zsText('L' + (cleared + 1), ax + ar, ay, {
        font: 'bold ' + Math.round(ar * 0.78) + 'px sans-serif', col: '#FFFCF0', lw: 3
      });

      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(255,240,208,0.98)';
      ctx.font = 'bold 25px sans-serif';
      ctx.fillText('先锋官', ax + ar * 2 + 16, ay - 12);
      ctx.fillStyle = 'rgba(210,180,135,0.75)';
      ctx.font = '18px sans-serif';
      ctx.fillText('海底无双大猎杀', ax + ar * 2 + 16, ay + 16);

      // 右：资源胶囊（核心 / 招募券 / 关卡）
      var pills = [
        { txt: '◈ ' + meta.cores, col: '255,206,120', w: 168 },
        { txt: '票 ' + (meta.gachaTick || 0), col: '150,225,255', w: 128 },
        { txt: '关 ' + cleared + '/' + MAX_STAGE, col: '190,240,150', w: 178 }
      ];
      var px = W * 0.955;
      for (var pi = pills.length - 1; pi >= 0; pi--) {
        var pill = pills[pi];
        var pr2 = { x: px - pill.w, y: ay - th * 0.20, w: pill.w, h: th * 0.40 };
        var pg = ctx.createLinearGradient(0, pr2.y, 0, pr2.y + pr2.h);
        pg.addColorStop(0, 'rgba(' + pill.col + ',0.26)');
        pg.addColorStop(1, 'rgba(' + pill.col + ',0.10)');
        roundRect(pr2.x, pr2.y, pr2.w, pr2.h, pr2.h / 2, pg);
        ctx.strokeStyle = 'rgba(' + pill.col + ',0.65)';
        ctx.lineWidth = 2;
        ctx.strokeRect(pr2.x, pr2.y, pr2.w, pr2.h);
        ctx.fillStyle = 'rgba(255,255,255,0.22)';
        roundRect(pr2.x + 6, pr2.y + 2, pr2.w - 12, pr2.h * 0.26, pr2.h * 0.13, ctx.fillStyle);
        zsText(pill.txt, pr2.x + pr2.w / 2, pr2.y + pr2.h / 2 + 1, {
          font: 'bold 21px sans-serif', col: 'rgba(' + pill.col + ',1)', lw: 3
        });
        px -= pill.w + 12;
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    /* ================= 底部五栏 ================= */
    function renderBottomNav() {
      var nh = navH(), ny = H - nh;
      ctx.fillStyle = 'rgba(6,16,20,0.95)';
      ctx.fillRect(0, ny, W, nh);
      ctx.fillStyle = 'rgba(90,200,185,0.20)';
      ctx.fillRect(0, ny, W, 2);

      for (var i = 0; i < NAV_ITEMS.length; i++) {
        var r = navRect(i);
        var on = NAV_PAGES[i] === homeTab;
        if (on) {
          // 选中项：一块上亮下暗的胶囊底 + 顶部一道短光条 + 细描边
          var ng = ctx.createLinearGradient(r.x, r.y, r.x, r.y + r.h);
          ng.addColorStop(0, 'rgba(60,200,175,0.26)');
          ng.addColorStop(1, 'rgba(24,90,96,0.10)');
          roundRect(r.x + 10, r.y + 8, r.w - 20, r.h - 14, 12, ng);
          ctx.strokeStyle = 'rgba(140,245,220,0.30)';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(r.x + 10, r.y + 8, r.w - 20, r.h - 14);
          var tg = ctx.createLinearGradient(r.x + r.w / 2 - 34, 0, r.x + r.w / 2 + 34, 0);
          tg.addColorStop(0, 'rgba(120,250,220,0)');
          tg.addColorStop(0.5, 'rgba(150,255,235,0.95)');
          tg.addColorStop(1, 'rgba(120,250,220,0)');
          ctx.fillStyle = tg;
          ctx.fillRect(r.x + r.w / 2 - 34, r.y + 3, 68, 3);
        }
        // 图标：几何符号，不用素材
        var gx2 = r.x + r.w / 2, gy2 = r.y + r.h * 0.36, gr = Math.min(r.w * 0.16, nh * 0.22);
        ctx.strokeStyle = on ? 'rgba(150,255,230,0.95)' : 'rgba(120,170,175,0.55)';
        ctx.lineWidth = 2.5;
        if (i === 0) {                       // 装备：菱形
          ctx.beginPath();
          ctx.moveTo(gx2, gy2 - gr); ctx.lineTo(gx2 + gr, gy2);
          ctx.lineTo(gx2, gy2 + gr); ctx.lineTo(gx2 - gr, gy2);
          ctx.closePath(); ctx.stroke();
        } else if (i === 1) {                // 科技：三角
          ctx.beginPath();
          ctx.moveTo(gx2, gy2 - gr); ctx.lineTo(gx2 + gr, gy2 + gr * 0.8);
          ctx.lineTo(gx2 - gr, gy2 + gr * 0.8);
          ctx.closePath(); ctx.stroke();
        } else if (i === 2) {                // 战斗：准星
          ctx.beginPath(); ctx.arc(gx2, gy2, gr * 0.72, 0, TAU); ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(gx2 - gr, gy2); ctx.lineTo(gx2 + gr, gy2);
          ctx.moveTo(gx2, gy2 - gr); ctx.lineTo(gx2, gy2 + gr);
          ctx.stroke();
        } else if (i === 3) {                // 飞船：锥形
          ctx.beginPath();
          ctx.moveTo(gx2, gy2 - gr); ctx.lineTo(gx2 + gr * 0.62, gy2 + gr * 0.55);
          ctx.lineTo(gx2, gy2 + gr * 0.25); ctx.lineTo(gx2 - gr * 0.62, gy2 + gr * 0.55);
          ctx.closePath(); ctx.stroke();
        } else if (i === 4) {                // 任务：清单（三条横线 + 勾）
          ctx.strokeRect(gx2 - gr * 0.78, gy2 - gr, gr * 1.56, gr * 2.0);
          for (var tl = 0; tl < 3; tl++) {
            ctx.beginPath();
            ctx.moveTo(gx2 - gr * 0.40, gy2 - gr * 0.45 + tl * gr * 0.45);
            ctx.lineTo(gx2 + gr * 0.55, gy2 - gr * 0.45 + tl * gr * 0.45);
            ctx.stroke();
          }
        } else {                             // 商店：袋子
          ctx.beginPath();
          ctx.moveTo(gx2 - gr * 0.8, gy2 - gr * 0.3);
          ctx.lineTo(gx2 + gr * 0.8, gy2 - gr * 0.3);
          ctx.lineTo(gx2 + gr * 0.6, gy2 + gr);
          ctx.lineTo(gx2 - gr * 0.6, gy2 + gr);
          ctx.closePath(); ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(gx2 - gr * 0.35, gy2 - gr * 0.3);
          ctx.lineTo(gx2 - gr * 0.35, gy2 - gr * 0.62);
          ctx.moveTo(gx2 + gr * 0.35, gy2 - gr * 0.3);
          ctx.lineTo(gx2 + gr * 0.35, gy2 - gr * 0.62);
          ctx.stroke();
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = on ? 'rgba(190,255,240,1)' : 'rgba(140,185,185,0.7)';
        ctx.font = (on ? 'bold ' : '') + Math.round(Math.max(15, Math.min(21, nh * 0.36))) + 'px sans-serif';
        ctx.fillText(NAV_ITEMS[i], gx2, r.y + r.h * 0.76);
        // 导航红点：有能做的事就报数（任务可领 / 商店够十连或够兑换）
        var nb = 0;
        if (NAV_PAGES[i] === 'task') nb = taskClaimableCount();
        if (NAV_PAGES[i] === 'shop') {
          var sList0 = superShips();
          nb = 0;
          for (var sk0 = 0; sk0 < sList0.length; sk0++) {
            if (meta.ships.indexOf(sList0[sk0]) < 0 && (meta.frag || 0) >= SHIPS[sList0[sk0]].frag) nb++;
          }
          if (nb === 0 && (meta.gachaTick || 0) >= 10) nb = 1;
        }
        if (nb > 0) zsBadge(gx2 + gr * 1.5, gy2 - gr * 1.1, nb > 9 ? '9+' : nb, 12);
      }
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    /* ================= 主界面（fight） ================= */
    // 拍扁版「开始游戏」大按钮配色：金光 + 底部厚边 + 白描边字
    function pageFight() {
      var cp = curPick(), hiS = pickStageHi();
      var sk = mode === 'endless' ? null : ELEMS[pickStageWeak(cp)];

      // ① 缎带标题（学它把关卡名挂在框顶上）
      zsRibbon(mode === 'endless' ? '无 尽 深 渊' : ('第 ' + cp + ' 关'), homeCT() + homeCH() * 0.072, { fs: 30 });
      if (cp === hiS && cp > 1 && mode !== 'endless') {
        zsBadge(W / 2 + W * 0.155, homeCT() + homeCH() * 0.072, '新', 15);
      }

      // ② 普通 / 精英 两个页签（精英点了直接翻关卡页的精英列表）
      var tabNames = ['普 通', '精 英'];
      for (var ti = 0; ti < 2; ti++) {
        var tr2 = fightTabRect(ti);
        var onT = (ti === 0);
        if (onT) {
          var tg2 = ctx.createLinearGradient(0, tr2.y, 0, tr2.y + tr2.h);
          tg2.addColorStop(0, 'rgba(255,214,140,0.92)');
          tg2.addColorStop(1, 'rgba(214,150,44,0.92)');
          roundRect(tr2.x, tr2.y, tr2.w, tr2.h, tr2.h / 2, tg2);
          ctx.strokeStyle = 'rgba(90,52,10,0.75)';
          ctx.lineWidth = 2;
          ctx.strokeRect(tr2.x, tr2.y, tr2.w, tr2.h);
          zsText(tabNames[ti], tr2.x + tr2.w / 2, tr2.y + tr2.h / 2,
            { font: 'bold 23px sans-serif', col: '#4A2C08', lw: 0, stroke: false });
        } else {
          roundRect(tr2.x, tr2.y, tr2.w, tr2.h, tr2.h / 2, 'rgba(22,52,60,0.72)');
          ctx.strokeStyle = 'rgba(150,215,210,0.45)';
          ctx.lineWidth = 2;
          ctx.strokeRect(tr2.x, tr2.y, tr2.w, tr2.h);
          zsText(tabNames[ti], tr2.x + tr2.w / 2, tr2.y + tr2.h / 2,
            { font: 'bold 23px sans-serif', col: 'rgba(180,228,222,0.9)', lw: 3 });
        }
      }

      // ③ 主视区：深海剖面 + 一圈金属框（框边比图亮一档，像游戏里的展示台）
      var br = stageBigRect();
      // 框体：外暗边 → 金线 → 内侧暗影
      ctx.fillStyle = 'rgba(6,4,2,0.55)';
      roundRect(br.x - 8, br.y - 8, br.w + 16, br.h + 16, 14, ctx.fillStyle);
      ctx.fillStyle = 'rgba(78,52,24,0.95)';
      roundRect(br.x - 6, br.y - 6, br.w + 12, br.h + 12, 12, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(255,204,132,0.85)';
      ctx.lineWidth = 2;
      ctx.strokeRect(br.x - 4, br.y - 4, br.w + 8, br.h + 8);

      // 画面本体：这一块直接用真背景素材（和局内同一批 bg 图），铺满后压一层暗光。
      // 之前这里画的是几何光锥 + 两只圆头水母，放大看全是硬边，撑不起「展示台」。
      var pvArt = bgArt();
      var pvOn = !!(pvArt && pvArt.ok && pvArt.el);
      ctx.save();
      ctx.beginPath();
      ctx.rect(br.x, br.y, br.w, br.h);
      ctx.clip();
      if (pvOn) {
        var ar0 = (pvArt.el.width || 1) / (pvArt.el.height || 1);
        var sw2 = br.w, sh2 = br.h;
        if (ar0 > br.w / br.h) { sh2 = br.h; sw2 = sh2 * ar0; } else { sw2 = br.w; sh2 = sw2 / ar0; }
        // 极慢的横移：静帧会被当成贴图，动一点才像「正在观测这片海沟」
        var ox2 = br.x + (br.w - sw2) * 0.5 + Math.sin(time * 0.7) * br.w * 0.012;
        var oy2 = br.y + (br.h - sh2) * 0.5 - br.h * 0.02;
        ctx.drawImage(pvArt.el, ox2, oy2, sw2, sh2);
        // 统一压暗压蓝：中间的机体和底部信息带要跳出来
        ctx.fillStyle = 'rgba(3,14,22,' + (pvArt.grade + 0.12) + ')';
        ctx.fillRect(br.x, br.y, br.w, br.h);
        // 纵深：上亮下暗
        var dg2 = ctx.createLinearGradient(0, br.y, 0, br.y + br.h);
        dg2.addColorStop(0, 'rgba(120,220,210,0.10)');
        dg2.addColorStop(0.55, 'rgba(0,0,0,0)');
        dg2.addColorStop(1, 'rgba(1,8,12,0.60)');
        ctx.fillStyle = dg2;
        ctx.fillRect(br.x, br.y, br.w, br.h);
        // 暗角：四角收进去，中间才像有一束光打下来
        var vg2 = ctx.createRadialGradient(br.x + br.w / 2, br.y + br.h * 0.55, br.h * 0.16,
          br.x + br.w / 2, br.y + br.h * 0.55, br.w * 0.80);
        vg2.addColorStop(0, 'rgba(0,0,0,0)');
        vg2.addColorStop(1, 'rgba(1,6,10,0.64)');
        ctx.fillStyle = vg2;
        ctx.fillRect(br.x, br.y, br.w, br.h);
      } else {
        var grd = ctx.createLinearGradient(0, br.y, 0, br.y + br.h);
        grd.addColorStop(0, 'rgba(12,58,68,0.96)');
        grd.addColorStop(0.55, 'rgba(8,30,40,0.96)');
        grd.addColorStop(1, 'rgba(3,12,16,0.98)');
        ctx.fillStyle = grd;
        ctx.fillRect(br.x, br.y, br.w, br.h);
        var lg = ctx.createLinearGradient(0, br.y, 0, br.y + br.h * 0.62);
        lg.addColorStop(0, 'rgba(150,255,235,0.26)');
        lg.addColorStop(1, 'rgba(120,220,210,0)');
        ctx.fillStyle = lg;
        ctx.fillRect(br.x, br.y, br.w, br.h * 0.62);
      }
      ctx.restore();

      // 中央：本体立绘 + 一圈冷光（战斗页是「看一眼就知道要开哪艘船」的地方）
      var pcx = br.x + br.w / 2, pcy = br.y + br.h * 0.62;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      drawGlow(glowCyan, pcx, pcy + 20, br.w * 0.30, 0.16);
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = 0.96;
      uiShipThumb(meta.ship, pcx, pcy, br.h * 0.40, br.w * 0.52);
      ctx.restore();
      // 战机的诱饵灯：立绘上没有，补一颗呼吸光点
      ctx.fillStyle = 'rgba(255,190,110,' + (0.55 + 0.30 * Math.sin(time * 2.5)) + ')';
      ctx.beginPath(); ctx.arc(pcx, pcy - br.h * 0.26, 8, 0, TAU); ctx.fill();

      // 预览框四角括号：把这一块从「背景图」升级成「仪表框」
      uiCorners(br, 'rgba(150,245,225,0.55)', br.w * 0.075, 3);
      // 框底一条关卡信息带
      var stripH = br.h * 0.13;
      var sg = ctx.createLinearGradient(0, br.y + br.h - stripH, 0, br.y + br.h);
      sg.addColorStop(0, 'rgba(4,20,26,0)');
      sg.addColorStop(1, 'rgba(4,20,26,0.88)');
      ctx.fillStyle = sg;
      ctx.fillRect(br.x + 2, br.y + br.h - stripH, br.w - 4, stripH);
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(190,245,235,0.92)';
      ctx.font = 'bold 20px sans-serif';
      ctx.fillText(mode === 'endless' ? '海沟 · 无尽' : '海沟 · 主线', br.x + 16, br.y + br.h - stripH * 0.45);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(255,220,160,0.9)';
      ctx.font = 'bold 19px sans-serif';
      ctx.fillText('弱点 ' + (sk ? sk.name : '—') + '　·　已通 ' + clearedStages() + '/' + MAX_STAGE,
        br.x + br.w - 16, br.y + br.h - stripH * 0.45);
      ctx.textAlign = 'center';

      // 左右箭头：圆形金边按钮，压在展示台两侧（它那边的翻页箭头也是这么坐的）
      for (var di = 0; di < 2; di++) {
        var dir = di === 0 ? -1 : 1;
        var ar2 = stageArrowRect(dir);
        var canGo = dir < 0 ? (mode === 'stage' && cp > 1) : (mode === 'stage' && cp < hiS);
        var acx = ar2.x + ar2.w / 2, acy = ar2.y + ar2.h / 2, arr = Math.min(ar2.w, ar2.h) * 0.52;
        ctx.fillStyle = 'rgba(6,4,2,0.45)';
        ctx.beginPath(); ctx.arc(acx, acy + 4, arr, 0, TAU); ctx.fill();
        var ag = ctx.createLinearGradient(0, acy - arr, 0, acy + arr);
        ag.addColorStop(0, canGo ? 'rgba(255,216,140,0.95)' : 'rgba(96,88,72,0.55)');
        ag.addColorStop(1, canGo ? 'rgba(196,124,26,0.95)' : 'rgba(50,46,38,0.55)');
        ctx.beginPath(); ctx.arc(acx, acy, arr, 0, TAU); ctx.fillStyle = ag; ctx.fill();
        ctx.strokeStyle = canGo ? 'rgba(90,52,10,0.85)' : 'rgba(40,36,30,0.6)';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(acx, acy, arr, 0, TAU); ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.beginPath(); ctx.arc(acx, acy - arr * 0.35, arr * 0.62, Math.PI, TAU); ctx.fill();
        zsText(dir < 0 ? '‹' : '›', acx, acy + 2, {
          font: 'bold ' + Math.round(arr * 1.25) + 'px sans-serif',
          col: canGo ? '#FFF6DC' : 'rgba(150,145,130,0.8)', lw: 4,
          strokeCol: canGo ? 'rgba(90,46,6,0.85)' : 'rgba(20,18,14,0.5)'
        });
      }

      // 三格奖励槽：小牌 + 上方图标点，跟它下面那排「先遣通关 / 80% / 完全通关」同构
      var rw = [['通关奖励', '◈ ' + (6 + cp * 4), '255,206,120', '◈'], ['首通宝箱', cp >= (meta.bestStage || 1) ? '未领取' : '已领取', '150,235,215', '✦'], ['无尽纪录', (meta.bestEndless || 0) + ' 波', '170,205,255', '∞']];
      for (var ri2 = 0; ri2 < 3; ri2++) {
        var rr3 = rewardSlotRect(ri2);
        zsCard(rr3, 9, { c1: 'rgba(' + rw[ri2][2] + ',0.20)', c2: 'rgba(8,24,28,0.62)', stroke: 'rgba(' + rw[ri2][2] + ',0.55)' });
        var chipS = rr3.h * 0.42;
        zsChip({ x: rr3.x + 10, y: rr3.y + rr3.h * 0.29, w: chipS, h: chipS }, rw[ri2][3], rw[ri2][2], { gs: 0.42 });
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(178,214,208,0.86)';
        ctx.font = '18px sans-serif';
        ctx.fillText(rw[ri2][0], rr3.x + 10 + chipS + 10, rr3.y + rr3.h * 0.30);
        zsText(rw[ri2][1], rr3.x + 10 + chipS + 10, rr3.y + rr3.h * 0.68, {
          font: 'bold 22px sans-serif', col: 'rgba(' + rw[ri2][2] + ',1)', align: 'left', lw: 3
        });
      }

      // 出击大按钮：整页唯一的主操作，做成金光厚胶囊（跟它的「开始游戏」一个位置）
      var goR = fightGoRect();
      var glow = 0.5 + 0.5 * Math.sin(time * 3);
      ctx.strokeStyle = 'rgba(255,224,160,' + (0.20 + 0.22 * glow) + ')';
      ctx.lineWidth = 10;
      ctx.beginPath();
      roundRect(goR.x - 3, goR.y - 3, goR.w + 6, goR.h + 6, (goR.h + 6) / 2, 'rgba(0,0,0,0)');
      ctx.stroke();
      zsBtn(goR, mode === 'endless' ? '开 始 无 尽' : '开 始 游 戏', {
        tone: 'gold', fs: 42, sub: mode === 'endless' ? '' : ('第 ' + cp + ' 关 · 守住这一关')
      });

      // 无尽小按钮：绿色副操作，和它的「副本邀请」同一颗 pill
      var eR = fightEndlessRect();
      zsBtn(eR, mode === 'endless' ? '返回主线' : '切 无 尽', { tone: 'green', fs: 21 });

      // 底部信息行：弱点/已通已经写在预览框下沿，这里只留最高分
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(140,200,195,0.60)';
      ctx.font = '19px sans-serif';
      ctx.fillText(best > 0 ? ('最高分 ' + best) : '还没走到底', W * 0.05, rewardSlotRect(0).y + rewardSlotRect(0).h + homeCH() * 0.055);

      // 福利入口：每日、七天、体验卡都收在这一页；有可领的挂个数字，别让人忘了点
      var fgR = fightGiftRect();
      var giftN = (dailyReady() ? 1 : 0) + newbieLeft() + ((meta.trialCard || 0) > 0 ? 1 : 0);
      if (giftN > 0) {
        ctx.strokeStyle = 'rgba(255,224,160,' + (0.22 + 0.22 * Math.sin(time * 3.4)).toFixed(2) + ')';
        ctx.lineWidth = 6;
        ctx.strokeRect(fgR.x - 3, fgR.y - 3, fgR.w + 6, fgR.h + 6);
      }
      zsBtn(fgR, '福 利' + (giftN > 0 ? ' · ' + giftN : ''), { tone: giftN > 0 ? 'gold' : 'blue', fs: 19 });

      /* ---- 副本入口：直接摆在主页，写清楚打到第几关开了什么 ---- */
      var dR = fightDungeonRect();
      var dn = dgNews();
      var dAny = dn.eq;
      zsCard(dR, 11, {
        c1: dAny ? 'rgba(255,206,120,0.30)' : 'rgba(36,84,92,0.55)',
        c2: 'rgba(8,24,28,0.62)',
        stroke: dAny ? 'rgba(255,214,140,' + (0.62 + 0.28 * Math.sin(time * 4)).toFixed(2) + ')' : 'rgba(150,210,200,0.35)'
      });
      zsChip({ x: dR.x + 18, y: dR.y + dR.h * 0.42, w: dR.h * 0.36, h: dR.h * 0.36 }, '◆', '255,205,140', { gs: 0.44 });

      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(255,224,170,0.98)';
      ctx.font = 'bold 24px sans-serif';
      ctx.fillText('装备副本', dR.x + 100, dR.y + dR.h * 0.27);
      ctx.fillStyle = dn.eqMax > 0 ? 'rgba(255,238,205,0.92)' : 'rgba(150,175,180,0.75)';
      ctx.font = '19px sans-serif';
      ctx.fillText(dn.eqMax > 0 ? ('已开 ' + dn.eqMax + ' / ' + DG_EQ_N + ' 档') : '未解锁', dR.x + 100, dR.y + dR.h * 0.55);
      ctx.fillStyle = 'rgba(190,215,210,0.66)';
      ctx.font = '17px sans-serif';
      ctx.fillText(dn.eqMax > 0
        ? (dn.eqNext ? ('通关第 ' + dn.eqNext + ' 关 · 开下一档') : '已全部开放')
        : ('通关第 ' + DG_EQ_TIERS[0] + ' 关解锁'), dR.x + 100, dR.y + dR.h * 0.78);
      // 有新解锁的角标
      if (dAny) {
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(255,224,140,0.95)';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText('新', dR.x + dR.w - 22, dR.y + dR.h * 0.26);
        ctx.fillStyle = 'rgba(255,190,90,0.9)';
        ctx.beginPath();
        ctx.arc(dR.x + dR.w - 40, dR.y + dR.h * 0.26, 5 + 2 * Math.sin(time * 6), 0, TAU);
        ctx.fill();
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    /* ================= 关卡选择（stage） ================= */
    function pageStageSel() {
      // 四个 tab：普通 / 精英 / 无尽 / 副本
      var tabs = ['主线（普通）', '主线（精英）', '无尽深渊', '副本'];
      for (var ti = 0; ti < 4; ti++) {
        var r = stageTabRect(ti);
        var active = (mode === 'endless') ? (ti === 2) : (ti === stageTab);
        ctx.fillStyle = active ? 'rgba(40,150,135,0.30)' : 'rgba(24,48,54,0.30)';
        roundRect(r.x, r.y, r.w, r.h, 8, ctx.fillStyle);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = active ? 'rgba(190,255,240,0.98)' : 'rgba(130,175,180,0.7)';
        ctx.font = (active ? 'bold ' : '') + '23px sans-serif';
        ctx.fillText(tabs[ti], r.x + r.w / 2, r.y + r.h / 2);
        // 副本 tab 上有新解锁就点个金点，玩家才会去点它
        if (ti === 3) {
          var dn2 = dgNews();
          if (dn2.eq) {
            ctx.fillStyle = 'rgba(255,206,120,0.95)';
            ctx.beginPath();
            ctx.arc(r.x + r.w - 20, r.y + 13, 8 + 1.5 * Math.sin(time * 6), 0, TAU);
            ctx.fill();
            ctx.fillStyle = 'rgba(70,34,8,0.95)';
            ctx.font = 'bold 13px sans-serif';
            ctx.fillText('新', r.x + r.w - 20, r.y + 13);
          }
        }
      }

      if (mode === 'endless') {
        // 无尽页：一张大卡说明规则
        var br2 = { x: 140, y: homeCT() + homeCH() * 0.12, w: W - 280, h: homeCH() * 0.50 };
        ctx.fillStyle = 'rgba(120,60,45,0.26)';
        roundRect(br2.x, br2.y, br2.w, br2.h, 14, ctx.fillStyle);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(255,215,175,0.98)';
        ctx.font = 'bold 40px sans-serif';
        ctx.fillText('无尽深渊', W / 2, br2.y + br2.h * 0.18);
        ctx.fillStyle = 'rgba(235,210,195,0.85)';
        ctx.font = '24px sans-serif';
        ctx.fillText('波次不设上限，每 6 波一场 Boss', W / 2, br2.y + br2.h * 0.40);
        ctx.fillText('死了就结束，记录你推到的最高波', W / 2, br2.y + br2.h * 0.54);
        ctx.fillStyle = 'rgba(255,235,160,0.95)';
        ctx.font = 'bold 30px sans-serif';
        ctx.fillText('当前最高：' + (meta.bestEndless || 0) + ' 波', W / 2, br2.y + br2.h * 0.78);

        var goR2 = stageGoRect();
        ctx.fillStyle = 'rgba(255,190,110,0.12)';
        roundRect(goR2.x, goR2.y, goR2.w, goR2.h, 14, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(255,205,140,0.6)';
        ctx.lineWidth = 3;
        ctx.strokeRect(goR2.x, goR2.y, goR2.w, goR2.h);
        ctx.fillStyle = 'rgba(255,240,205,0.98)';
        ctx.font = 'bold 40px sans-serif';
        ctx.fillText('开始无尽', goR2.x + goR2.w / 2, goR2.y + goR2.h / 2);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        return;
      }

      // 副本 tab：装备副本
      if (stageTab === 3) { pageDungeon(); return; }

      // 精英 tab：每 5 关一场，逻辑暂与普通关一致（不单独放开）
      if (stageTab === 1) {
        var elites = [5, 10, 15, 20];
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(255,215,150,0.95)';
        ctx.font = 'bold 26px sans-serif';
        ctx.fillText('精英关：每 5 关一场，敌人更厚、收获更丰', W / 2, homeCT() + homeCH() * 0.135);
        for (var ej = 0; ej < elites.length; ej++) {
          var er3 = {
            x: 40 + ej * 250,
            y: homeCT() + homeCH() * 0.22,
            w: 238, h: homeCH() * 0.32
          };
          var no3 = elites[ej], open3 = no3 <= pickStageHi();
          ctx.fillStyle = open3 ? 'rgba(120,90,40,0.30)' : 'rgba(40,40,46,0.34)';
          roundRect(er3.x, er3.y, er3.w, er3.h, 12, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(255,205,120,' + (open3 ? 0.7 : 0.22) + ')';
          ctx.lineWidth = 3;
          ctx.strokeRect(er3.x, er3.y, er3.w, er3.h);
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillStyle = open3 ? 'rgba(255,240,215,0.98)' : 'rgba(145,148,160,0.6)';
          ctx.font = 'bold 32px sans-serif';
          ctx.fillText('第 ' + no3 + ' 关', er3.x + er3.w / 2, er3.y + er3.h * 0.38);
          ctx.font = '20px sans-serif';
          ctx.fillStyle = open3 ? 'rgba(255,225,170,0.85)' : 'rgba(135,138,150,0.5)';
          ctx.fillText(open3 ? '收获更丰' : '未解锁', er3.x + er3.w / 2, er3.y + er3.h * 0.72);
        }
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(150,200,200,0.6)';
        ctx.font = '22px sans-serif';
        ctx.fillText('战斗流程与普通关一致，暂未单独开放', W / 2, homeCT() + homeCH() * 0.66);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        return;
      }

      // 主线网格：20 关
      var hi3 = pickStageHi(), cur3 = curPick();
      for (var si = 0; si < MAX_STAGE; si++) {
        var cr3 = stageCellRect(si);
        var no = si + 1;
        var open = no <= hi3;
        var elite = no % 5 === 0;
        var passing = no < (meta.bestStage || 1);
        ctx.fillStyle = !open ? 'rgba(20,34,40,0.45)' : (no === cur3 ? 'rgba(40,160,140,0.34)' : 'rgba(28,58,66,0.42)');
        roundRect(cr3.x, cr3.y, cr3.w, cr3.h, 10, ctx.fillStyle);
        if (no === cur3 || elite) {
          ctx.strokeStyle = no === cur3 ? 'rgba(150,255,230,0.9)' : 'rgba(255,205,120,0.7)';
          ctx.lineWidth = 3;
          ctx.strokeRect(cr3.x, cr3.y, cr3.w, cr3.h);
        }
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = open ? 'rgba(225,255,248,0.96)' : 'rgba(110,140,145,0.5)';
        ctx.font = 'bold 30px sans-serif';
        ctx.fillText(open ? String(no) : '锁', cr3.x + cr3.w / 2, cr3.y + cr3.h * 0.34);

        // 星级：三颗小星，打到几星就亮几颗；锁着的关不画星，免得一片空心
        var sN3 = stageStars(no);
        if (open) {
          for (var st6 = 0; st6 < 3; st6++) {
            drawStarShape(cr3.x + cr3.w / 2 + (st6 - 1) * 30, cr3.y + cr3.h * 0.635, 12, sN3 > st6);
          }
        }
        ctx.font = '16px sans-serif';
        if (elite && open) {
          ctx.fillStyle = 'rgba(255,210,140,0.95)';
          ctx.fillText('精英', cr3.x + cr3.w / 2, cr3.y + cr3.h * 0.88);
        } else if (open && !sN3) {
          ctx.fillStyle = 'rgba(150,190,195,0.55)';
          ctx.fillText('未通关', cr3.x + cr3.w / 2, cr3.y + cr3.h * 0.88);
        }
        // 弱点色点
        if (open) {
          var el4 = ELEMS[pickStageWeak(no)];
          ctx.fillStyle = el4.col + '0.95)';
          ctx.beginPath();
          ctx.arc(cr3.x + cr3.w * 0.84, cr3.y + cr3.h * 0.22, 5, 0, TAU);
          ctx.fill();
        }
      }

      // 章节奖励：每 5 关一章，累计星数够门槛才能领（门槛 10 / 12 / 15 星）
      var curChap = chapOfStage(cur3), chs = chapStars(curChap), chMax = chapMaxStars(curChap);
      var cR2 = chapStripRect();
      zsCard(cR2, 10, { c1: 'rgba(96,150,70,0.34)', c2: 'rgba(10,28,22,0.66)', stroke: 'rgba(190,235,140,0.50)' });
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(235,255,225,0.98)';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('第 ' + curChap + ' 章', cR2.x + 14, cR2.y + cR2.h * 0.33);
      ctx.fillStyle = chs >= chMax ? 'rgba(255,225,150,0.98)' : 'rgba(205,238,195,0.92)';
      ctx.font = '19px sans-serif';
      var ntC = chapNextTier(curChap);
      var allDone = chapClaimed(curChap, 1) && chapClaimed(curChap, 2) && chapClaimed(curChap, 3);
      if (ntC >= 0) {
        var tC = CHAP_TIERS[ntC];
        ctx.fillText('★ ' + chs + ' / ' + chMax + '　下一档 ' + tC.st + '★：◈ ' + (tC.core * curChap) +
          ' · 券 ' + tC.tick + (tC.frag ? ' · 碎片 ' + (tC.frag + (curChap - 1) * 40) : ''),
          cR2.x + 14, cR2.y + cR2.h * 0.74);
      } else if (allDone) {
        ctx.fillText('★ ' + chs + ' / ' + chMax + '　这一章的三档都领完了',
          cR2.x + 14, cR2.y + cR2.h * 0.74);
      } else {
        // 还差星星：把「差多少」直接写出来，别让人以为按钮坏了
        var needC = CHAP_TIERS[0].st;
        for (var tiC = 0; tiC < CHAP_TIERS.length; tiC++) {
          if (!chapClaimed(curChap, tiC + 1)) { needC = CHAP_TIERS[tiC].st; break; }
        }
        ctx.fillText('★ ' + chs + ' / ' + chMax + '　还差 ' + Math.max(0, needC - chs) + ' 星才能领第一档',
          cR2.x + 14, cR2.y + cR2.h * 0.74);
      }
      var cbR = chapClaimRect();
      if (ntC >= 0) zsBtn(cbR, '领 奖', { tone: 'gold', fs: 20 });
      else if (allDone) zsBtn(cbR, '已 领 完', { tone: 'gray', fs: 18 });
      else zsBtn(cbR, '还 差 星', { tone: 'gray', fs: 17 });

      // 选中关详情
      var dr = stageDetailRect();
      ctx.fillStyle = 'rgba(24,52,58,0.34)';
      roundRect(dr.x, dr.y, dr.w, dr.h, 10, ctx.fillStyle);
      var el5 = ELEMS[pickStageWeak(cur3)];
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(190,240,232,0.9)';
      ctx.font = '24px sans-serif';
      ctx.fillText('第 ' + cur3 + ' 关　弱点：', dr.x + 18, dr.y + dr.h / 2);
      var wTxt = el5.name;
      var wW = ctx.measureText('第 ' + cur3 + ' 关　弱点：').width;
      ctx.fillStyle = el5.col + '0.98)';
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText(wTxt, dr.x + 18 + wW + 6, dr.y + dr.h / 2);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(255,225,170,0.9)';
      ctx.font = '19px sans-serif';
      ctx.fillText('二星 ' + (star2Score(cur3) / 10000).toFixed(1) + ' 万　三星 ' +
        (star3Score(cur3) / 10000).toFixed(1) + ' 万', dr.x + dr.w - 18, dr.y + dr.h / 2);

      // 出击
      var goR3 = stageGoRect();
      var g2 = 0.5 + 0.5 * Math.sin(time * 3);
      ctx.fillStyle = 'rgba(255,190,110,' + (0.10 + 0.08 * g2) + ')';
      roundRect(goR3.x, goR3.y, goR3.w, goR3.h, 14, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(255,205,140,' + (0.55 + 0.3 * g2) + ')';
      ctx.lineWidth = 3;
      ctx.strokeRect(goR3.x, goR3.y, goR3.w, goR3.h);
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,240,205,0.98)';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText('出 击', goR3.x + goR3.w / 2, goR3.y + goR3.h / 2);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ---------------- 副本页（装备副本） ----------------
     * 这一页要回答三个问题：能不能打、打哪一层、打到了什么。
     * 所以每格都直接把「解锁关卡」画出来，未解锁不是灰色一片，而是写明第几关开。
     * ---------------------------------------------------------------- */
    var dungeonPick = null;      // { kind:'eq', tier:n }
    function dungeonCur() {
      if (dungeonPick) return dungeonPick;
      // 默认落在「最新解锁的那个大关」，没有就落在第一个
      return { kind: 'eq', tier: Math.max(1, dgEqMaxOpen()) };
    }
    function pageDungeon() {
      var pk = dungeonCur();
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';

      // ---- 装备副本 ----
      ctx.fillStyle = 'rgba(255,214,140,0.95)';
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText('装备副本', W * 0.05, homeCT() + homeCH() * 0.055);
      ctx.fillStyle = 'rgba(150,205,205,0.72)';
      ctx.font = '20px sans-serif';
      ctx.fillText('四个大关：第 5 / 10 / 15 / 20 关各开一个 · 掉落比同关主线更狠',
        W * 0.05 + 118, homeCT() + homeCH() * 0.055);

      for (var i = 0; i < DG_EQ_N; i++) {
        var r = dgEqCellRect(i), tno = i + 1, no = DG_EQ_TIERS[i];
        var open = dungeonEqOpen(tno);
        var on = pk.kind === 'eq' && pk.tier === tno;
        var cleared = stageCleared(no);
        ctx.fillStyle = !open ? 'rgba(22,34,40,0.42)'
          : (on ? 'rgba(56,140,120,0.36)' : (cleared ? 'rgba(40,74,66,0.34)' : 'rgba(28,56,62,0.34)'));
        roundRect(r.x, r.y, r.w, r.h, 9, ctx.fillStyle);
        if (on) {
          ctx.strokeStyle = 'rgba(255,214,140,0.95)';
          ctx.lineWidth = 3;
          ctx.strokeRect(r.x, r.y, r.w, r.h);
        } else if (open) {
          ctx.strokeStyle = 'rgba(255,205,130,0.42)';
          ctx.lineWidth = 2;
          ctx.strokeRect(r.x, r.y, r.w, r.h);
        }
        ctx.textAlign = 'center';
        ctx.fillStyle = open ? 'rgba(255,240,210,0.98)' : 'rgba(110,138,144,0.55)';
        ctx.font = 'bold 26px sans-serif';
        ctx.fillText(open ? (no + ' 关') : '锁', r.x + r.w / 2, r.y + r.h * 0.34);
        ctx.font = '19px sans-serif';
        if (open) {
          ctx.fillStyle = 'rgba(255,208,140,0.85)';
          ctx.fillText('强化掉落' + (cleared ? ' ★' : ''), r.x + r.w / 2, r.y + r.h * 0.70);
        } else {
          ctx.fillStyle = 'rgba(120,150,155,0.5)';
          ctx.fillText('通关 ' + no + ' 关开', r.x + r.w / 2, r.y + r.h * 0.70);
        }
      }

      // 选中说明
      var noteY = homeCT() + homeCH() * 0.545;
      ctx.textAlign = 'left';
      var okE = dungeonEqOpen(pk.tier);
      var selNo = dgEqTierNo(pk.tier);
      ctx.fillStyle = okE ? 'rgba(255,225,170,0.9)' : 'rgba(150,170,175,0.7)';
      ctx.font = '22px sans-serif';
      ctx.fillText(okE
        ? (selNo + ' 关强化件：一次性掉 3 件，数值和特性都比主线同关更硬 · 怪也比同关更凶')
        : (selNo + ' 关强化件未解锁：先把主线第 ' + selNo + ' 关打过去'), W * 0.05, noteY);

      // 规则卡：把「怎么算」讲清楚，副本页下半屏不再空着
      var ruleR = { x: 40, y: homeCT() + homeCH() * 0.615, w: 730, h: homeCH() * 0.375 };
      roundRect(ruleR.x, ruleR.y, ruleR.w, ruleR.h, 12, 'rgba(22,48,52,0.36)');
      ctx.strokeStyle = 'rgba(255,205,140,0.28)';
      ctx.lineWidth = 2;
      ctx.strokeRect(ruleR.x, ruleR.y, ruleR.w, ruleR.h);
      ctx.fillStyle = 'rgba(255,220,160,0.95)';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('这一档打什么', ruleR.x + 24, ruleR.y + ruleR.h * 0.20);
      ctx.font = '19px sans-serif';
      var rules = [
        '一次掉 3 件强化件：同部位、同关底，品质保底稀有',
        '属性与特性都是 ×1.25，穿上就是比主线同关硬一截',
        '敌人血量 ×2，不推进主线进度；重复打只刷新强化件'
      ];
      for (var ri = 0; ri < rules.length; ri++) {
        ctx.fillStyle = 'rgba(190,220,215,0.78)';
        ctx.fillText('· ' + rules[ri], ruleR.x + 24, ruleR.y + ruleR.h * (0.42 + ri * 0.18));
      }

      // 出击
      var goR = stageGoRect();
      var okGo = okE;
      var g2p = 0.5 + 0.5 * Math.sin(time * 3);
      ctx.fillStyle = okGo ? 'rgba(255,190,110,' + (0.10 + 0.08 * g2p) + ')' : 'rgba(60,70,76,0.30)';
      roundRect(goR.x, goR.y, goR.w, goR.h, 14, ctx.fillStyle);
      ctx.strokeStyle = okGo ? 'rgba(255,205,140,' + (0.55 + 0.3 * g2p) + ')' : 'rgba(120,140,150,0.4)';
      ctx.lineWidth = 3;
      ctx.strokeRect(goR.x, goR.y, goR.w, goR.h);
      ctx.textAlign = 'center';
      ctx.fillStyle = okGo ? 'rgba(255,240,205,0.98)' : 'rgba(150,170,175,0.78)';
      ctx.font = 'bold 38px sans-serif';
      ctx.fillText(okGo ? ('挑 战 · ' + selNo + ' 关') : '未 解 锁', goR.x + goR.w / 2, goR.y + goR.h / 2);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 装备（equip） ================= */

    // 一条属性的显示文本：洗练前后都走这一个口径，对比才对得上
    function eqReadout(i, e) {
      var s = EQ_SLOTS[i];
      var has = e && e.r >= 0 && e.v > 0;
      if (!has) return { txt: '空', name: '', col: 'rgba(120,160,190,0.5)', raw: 0 };
      var rr = EQ_RAR[e.r] || EQ_RAR[0];
      var val = (s.lo + (s.hi - s.lo) * e.v) * rr.mul * (1 + (e.lv || 0) * 0.10) * (e.q || 1);
      return {
        txt: s.unit === 'pct' ? '+' + Math.round(val * 100) + '%' : '+' + Math.round(val),
        name: rr.name,
        col: rr.light + '1)',
        raw: val
      };
    }
    // 这一档品质自己的数值区间（洗练能洗到的上下限），已经乘上等级与副本强化，
    // 所以和「主属性」显示的是同一个口径：普通 +0%~+14%、稀有 +18%~+24% …
    function eqBandText(i, e) {
      var s = EQ_SLOTS[i];
      var r = (e && e.r >= 0) ? (e.r | 0) : 0;
      var rr = EQ_RAR[Math.max(0, Math.min(EQ_RAR.length - 1, r))];
      var seg = EQ_VR[Math.max(0, Math.min(EQ_VR.length - 1, r))];
      var mul = rr.mul * (1 + ((e && e.lv) || 0) * 0.10) * ((e && e.q) || 1);
      function fmt(v) { return s.unit === 'pct' ? '+' + Math.round(v * 100) + '%' : '+' + Math.round(v); }
      var lo = (s.lo + (s.hi - s.lo) * seg[0]) * mul;
      var hi = (s.lo + (s.hi - s.lo) * seg[1]) * mul;
      return fmt(lo) + ' ~ ' + fmt(hi);
    }
    // 具名套装的三档一句话：3 件给数值、5 件给机制、6 件给质变
    function eqSetTierShort(sid) {
      var def = EQ_SETS[sid];
      if (!def) return '';
      var s5 = String(def.d5 || '').split('：')[0];
      var s6 = String(def.d6 || '').split('：')[0];
      return '3件 ' + def.d3 + '　5件 ' + s5 + '　6件 ' + s6;
    }
    function eqPendIndex() {
      for (var i = 0; i < 6; i++) if (eqPending[i]) return i;
      return -1;
    }
    function eqPendCount() {
      var n = 0;
      for (var i = 0; i < 6; i++) if (eqPending[i]) n++;
      return n;
    }
    var GUN_LABEL = {
      straight: '单线直射', spread: '密排弹幕', homing: '液滴追踪',
      heavy: '重炮单发', beam: '切割光束'
    };

    function pageEquip() {
      // 战机顶上：综合战力（装备 / 科技 / 机体等级全折进来），升级后旁边会飘 +N
      drawPowerBadge();
      // 左：战机立绘位（画的是这艘船真正的机体，不再是三角形占位）
      var ar3 = artRect();
      var lk2 = Math.max(0.62, Math.min(1, ar3.h / 396));   // 左栏纵向缩放（窄屏收紧）
      var grd2 = ctx.createLinearGradient(0, ar3.y, 0, ar3.y + ar3.h);
      grd2.addColorStop(0, 'rgba(14,58,66,0.85)');
      grd2.addColorStop(1, 'rgba(4,16,20,0.9)');
      ctx.fillStyle = grd2;
      ctx.fillRect(ar3.x, ar3.y, ar3.w, ar3.h);
      ctx.strokeStyle = 'rgba(110,215,200,0.35)';
      ctx.lineWidth = 2;
      ctx.strokeRect(ar3.x, ar3.y, ar3.w, ar3.h);

      // 套装共鸣条：同品质穿 3 件起生效，直接挂在立绘顶部
      var sb2 = eqSetBonus();
      var rb2 = { x: ar3.x + 10, y: ar3.y + 8 * lk2, w: ar3.w - 20, h: 54 * lk2 };
      ctx.fillStyle = sb2.n >= 3 ? (EQ_RAR[sb2.rar].col + '0.22)') : 'rgba(22,46,54,0.42)';
      roundRect(rb2.x, rb2.y, rb2.w, rb2.h, 8, ctx.fillStyle);
      ctx.strokeStyle = sb2.n >= 3 ? (EQ_RAR[sb2.rar].light + '0.8)') : 'rgba(100,160,170,0.24)';
      ctx.lineWidth = 2;
      ctx.strokeRect(rb2.x, rb2.y, rb2.w, rb2.h);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      if (sb2.n >= 3) {
        ctx.fillStyle = EQ_RAR[sb2.rar].light + '1)';
        ctx.font = 'bold ' + Math.round(10 + 12 * lk2) + 'px sans-serif';
        ctx.fillText('共鸣 · ' + EQ_RAR[sb2.rar].name + ' ' + sb2.n + ' 件', rb2.x + rb2.w / 2, rb2.y + rb2.h * 0.36);
        ctx.font = 'bold ' + Math.round(8 + 11 * lk2) + 'px sans-serif';
        ctx.fillText('全属性 +' + Math.round(sb2.add * 100) + '%（3/5/6 件：'
          + Math.round((0.04 + sb2.rar * 0.03) * 100) + '/' + Math.round((0.09 + sb2.rar * 0.03) * 100)
          + '/' + Math.round((0.15 + sb2.rar * 0.03) * 100) + '%）', rb2.x + rb2.w / 2, rb2.y + rb2.h * 0.74);
      } else {
        ctx.fillStyle = 'rgba(150,195,205,0.60)';
        ctx.font = Math.round(8 + 11 * lk2) + 'px sans-serif';
        ctx.fillText('共鸣：同品质 3 件起（5/6 件再涨）', rb2.x + rb2.w / 2, rb2.y + rb2.h * 0.36);
        ctx.font = Math.round(7 + 10 * lk2) + 'px sans-serif';
        ctx.fillStyle = 'rgba(150,195,205,0.50)';
        ctx.fillText('当前最多 ' + (sb2.n || 0) + ' 件 · 全属性一起加', rb2.x + rb2.w / 2, rb2.y + rb2.h * 0.74);
      }

      // 具名套装：横屏空间紧，压成贴底的单行签（套名 + 件数 + 数值/机制）
      var nsA = eqNamedSet();
      var nsRows = Math.min(2, nsA.list.length);
      var nsRowH = Math.round(14 + 12 * lk2);
      var nsTop = (nsRows > 0 ? ar3.y + ar3.h - 8 - nsRows * (nsRowH + 3) : ar3.y + ar3.h - 4);
      // 挂位与机体只占用「共鸣条下沿 ~ 套装签上沿」这一块
      var zTop = rb2.y + rb2.h + 4, zBot = nsTop - 2;
      var sh2 = SHIPS[meta.ship] || SHIPS[0];
      var scx = ar3.x + ar3.w / 2, scy = (zTop + zBot) / 2;
      previewEnergy = 0.62;          // 立绘里让诱饵灯亮一点，看得出它在工作
      previewOver = false;
      ctx.save();
      ctx.translate(scx, scy);
      var ps = Math.min(1.0, Math.min(ar3.w / 300, Math.max(0.42, (zBot - zTop) / 290)));
      ctx.scale(ps, ps);
      hullArtScale = 0.80;                 // 位图立绘比代码机体大，装备页收一点才不会顶到框
      hullForGun(sh2.gun || 'straight');
      hullArtScale = 1;
      ctx.restore();
      previewEnergy = null;

      if (nsRows > 0) {
        ctx.textBaseline = 'middle';
        for (var nsi = 0; nsi < nsRows; nsi++) {
          var it2 = nsA.list[nsi];
          var sd = EQ_SETS[it2.id];
          var tc = it2.n >= 6 ? 'rgba(255,205,110,' : (it2.n >= 5 ? 'rgba(200,160,255,' : 'rgba(150,230,215,');
          var star = it2.n >= 6 ? ' ★★' : (it2.n >= 5 ? ' ★' : '');
          var rx2 = ar3.x + 6, ry2 = nsTop + nsi * (nsRowH + 3), rw2 = ar3.w - 12, rh2 = nsRowH;
          ctx.fillStyle = 'rgba(4,16,20,0.72)';
          roundRect(rx2, ry2, rw2, rh2, 6, ctx.fillStyle);
          ctx.strokeStyle = tc + '0.8)';
          ctx.lineWidth = 2;
          ctx.strokeRect(rx2, ry2, rw2, rh2);
          ctx.fillStyle = sd.col + '1)';
          ctx.font = 'bold ' + Math.round(9 + 6 * lk2) + 'px sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(sd.nm, rx2 + 8, ry2 + rh2 * 0.52);
          ctx.fillStyle = tc + '1)';
          ctx.font = 'bold ' + Math.round(8 + 6 * lk2) + 'px sans-serif';
          ctx.fillText(it2.n + '/6' + star, rx2 + 58, ry2 + rh2 * 0.52);
          var pt2 = eqSetParts(it2);
          var ex2 = pt2.mech ? pt2.mech : (pt2.num || ('再凑 ' + Math.max(1, 3 - it2.n) + ' 件'));
          ctx.fillStyle = pt2.mech ? (tc + '0.95)') : 'rgba(225,242,238,0.85)';
          ctx.font = Math.round(7 + 6 * lk2) + 'px sans-serif';
          ctx.fillText(ex2.length > 19 ? ex2.slice(0, 18) + '…' : ex2, rx2 + 112, ry2 + rh2 * 0.52);
        }
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
      }

      // 六个装配位：挂在机体两侧的挂架上。空位是虚线圈，穿上了就是品质色框 + 部位图标。
      // 右侧那六行是"数据"，这一圈才是"我今天到底穿了哪几件"——一眼就能看出来
      var halfZ = (zBot - zTop) / 2;
      var MR0 = Math.round(Math.max(17, Math.min(30, Math.min(ar3.h * 0.085, halfZ * 0.34))));
      var mdy = Math.max(24, halfZ - MR0 - 21 * lk2);   // 矮屏上挂位跟着收，不压到强化条
      var MOUNT = [
        { dx: 104, dy: -mdy },   // 0 炮口：右上
        { dx: -104, dy: -mdy },  // 1 外壳：左上
        { dx: 104, dy: 0 },      // 2 齿轮：右中
        { dx: -104, dy: 0 },     // 3 透镜：左中
        { dx: 104, dy: mdy },    // 4 线圈：右下
        { dx: -104, dy: mdy }    // 5 尾鳍：左下
      ];
      var MR2 = MR0;
      for (var mo2 = 0; mo2 < 6; mo2++) {
        var mp = MOUNT[mo2];
        var mxx = scx + mp.dx, myy = scy + mp.dy;
        var eqS = meta.eq[mo2];
        var eqLocked = meta.eqLock[mo2] ? true : false;
        var hasF = eqS && eqS.r >= 0 && eqS.r < EQ_RAR.length && eqS.v > 0;
        var qc = hasF ? (EQ_RAR[eqS.r] || EQ_RAR[0]) : null;
        // 挂载臂（从机体伸到槽）
        ctx.strokeStyle = hasF ? (qc.light + '0.32)') : 'rgba(90,150,160,0.16)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(scx + mp.dx * 0.40, scy + mp.dy * 0.40);
        ctx.lineTo(mxx, myy);
        ctx.stroke();
        // 品质光晕
        if (hasF) {
          ctx.globalCompositeOperation = 'lighter';
          ctx.fillStyle = qc.col + '0.20)';
          ctx.beginPath();
          ctx.arc(mxx, myy, MR2 + 7, 0, TAU);
          ctx.fill();
          ctx.globalCompositeOperation = 'source-over';
        }
        // 槽底
        ctx.fillStyle = hasF ? 'rgba(9,32,38,0.78)' : 'rgba(8,24,30,0.52)';
        ctx.beginPath();
        ctx.arc(mxx, myy, MR2, 0, TAU);
        ctx.fill();
        if (hasF) {
          ctx.strokeStyle = qc.light + '0.95)';
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.arc(mxx, myy, MR2, 0, TAU);
          ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(105,165,175,0.42)';
          ctx.lineWidth = 1.8;
          if (ctx.setLineDash) ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.arc(mxx, myy, MR2, 0, TAU);
          ctx.stroke();
          if (ctx.setLineDash) ctx.setLineDash([]);
        }
        // 图标：实槽用品质色，空槽画个灰版的（一眼知道这格该放什么，而不是一个空洞）
        if (hasF) drawEqGlyph(mo2, mxx, myy, Math.round(MR2 * 0.97), qc.light + '1)');
        else drawEqGlyph(mo2, mxx, myy, Math.round(MR2 * 0.97), 'rgba(118,160,172,0.42)');
        // 套装徽记：挂在圆环顶上当"顶饰"，一眼看出这件属于哪套
        if (hasF && eqS.st !== undefined && eqS.st !== null && eqS.st >= 0 && EQ_SETS[eqS.st | 0]) {
          drawSetBadge(eqS.st | 0, mxx, myy - MR2, Math.round(MR2 * 0.58), 0.95, EQ_SETS[eqS.st | 0].col + '1)');
        }
        // 锁标：锁住的槽右上角挂一把小锁
        if (eqLocked) {
          var lq = MR2 / 30;
          ctx.fillStyle = 'rgba(255,206,120,0.9)';
          ctx.fillRect(mxx + 22 * lq, myy - (MR2 + 24), 22 * lq, 16 * lq);
          ctx.strokeStyle = 'rgba(255,214,140,0.95)';
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.arc(mxx + 33 * lq, myy - (MR2 + 26), 8 * lq, Math.PI, TAU);
          ctx.stroke();
        }
        // 部位名
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = hasF ? 'rgba(228,252,248,0.92)' : 'rgba(128,172,182,0.5)';
        ctx.font = 'bold ' + Math.round(12 + 8 * lk2) + 'px sans-serif';
        ctx.fillText(EQ_SLOTS[mo2].name, mxx, myy + MR2 + 18 * lk2);
      }

      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      // 立绘区里挂位占了中部、套装条占了底部，机身名只剩「套装条上方那一条缝」，
      // 于是把名字、弹道、强度压成一行，位置跟着套装条的实际高度走
      var nRows2 = Math.min(2, nsA.list.length);
      var nameY = (nRows2 ? nsTop : ar3.y + ar3.h) - 14;
      ctx.fillStyle = 'rgba(215,235,255,0.9)';
      ctx.font = 'bold ' + Math.round(11 + 8 * lk2) + 'px sans-serif';
      ctx.fillText(sh2.name + ' · ' + (GUN_LABEL[sh2.gun] || ''), scx, nameY);

      // 机体强化：贴在面板下沿的一条。飞船页只看不练，练船在这里
      var ub = shipUpBarRect();
      var upLv = shipLvOf(meta.ship), upMax = upLv >= SHIP_MAX_LV, upC = shipUpCost(meta.ship);
      var upCan = !upMax && meta.cores >= upC;
      ctx.fillStyle = upMax ? 'rgba(56,66,72,0.34)' : (upCan ? 'rgba(110,200,165,0.20)' : 'rgba(46,56,62,0.32)');
      roundRect(ub.x, ub.y, ub.w, ub.h, 10, ctx.fillStyle);
      ctx.strokeStyle = upMax ? 'rgba(140,160,160,0.40)' : (upCan ? 'rgba(150,255,200,0.78)' : 'rgba(120,145,155,0.45)');
      ctx.lineWidth = 2;
      ctx.strokeRect(ub.x, ub.y, ub.w, ub.h);
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = upMax ? 'rgba(190,210,205,0.85)' : 'rgba(205,245,235,0.96)';
      ctx.font = 'bold ' + Math.round(10 + 8 * lk2) + 'px sans-serif';
      ctx.fillText('机体强化 · ' + sh2.name, ub.x + 14, ub.y + ub.h * 0.54);
      ctx.textAlign = 'right';
      ctx.font = 'bold ' + Math.round(9 + 8 * lk2) + 'px sans-serif';
      ctx.fillStyle = upMax ? 'rgba(180,195,195,0.75)' : (upCan ? 'rgba(215,255,225,0.98)' : 'rgba(165,180,175,0.72)');
      ctx.fillText(upMax ? 'Lv ' + upLv + ' 已满级' : 'Lv ' + upLv + '/' + SHIP_MAX_LV + '　↑ ◈' + upC,
        ub.x + ub.w - 14, ub.y + ub.h * 0.54);

      // 右：六部位竖排（每格带锁）
      for (var ei = 0; ei < EQ_SLOTS.length; ei++) {
        var es2 = EQ_SLOTS[ei];
        var r2 = equipSlotRect(ei);
        var ee = meta.eq[ei];
        var has = ee.r >= 0 && ee.v > 0;
        var ro = eqReadout(ei, ee);
        var locked = meta.eqLock[ei] ? true : false;
        var pend = eqPending[ei];
        var cost2 = eqCostOf(ei);
        var lkN2 = eqLockCount(ei);
        var can2 = meta.cores >= cost2 && !locked && !pend;

        ctx.fillStyle = locked ? 'rgba(58,66,74,0.28)'
          : (has ? EQ_RAR[ee.r].col + '0.20)' : 'rgba(34,54,68,0.26)');
        roundRect(r2.x, r2.y, r2.w, r2.h, 8, ctx.fillStyle);
        if (pend) {
          ctx.strokeStyle = 'rgba(120,255,225,0.95)';
          ctx.lineWidth = 3;
          ctx.strokeRect(r2.x, r2.y, r2.w, r2.h);
        } else if (locked) {
          ctx.strokeStyle = 'rgba(255,206,120,0.55)';
          ctx.lineWidth = 2;
          ctx.strokeRect(r2.x, r2.y, r2.w, r2.h);
        } else if (has) {
          ctx.strokeStyle = EQ_RAR[ee.r].light + '0.9)';
          ctx.lineWidth = 2;
          ctx.strokeRect(r2.x, r2.y, r2.w, r2.h);
        }
        // 部位名（名字左边一个小图标，和左边挂架上是同一套图形，一眼能对上）
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        var ek2 = eqK(), nf2 = Math.round(11 + 9 * ek2), sf2 = Math.round(10 + 5 * ek2);
        var gcol = locked ? 'rgba(160,168,176,0.45)'
          : (has ? EQ_RAR[ee.r].light + '0.92)' : 'rgba(120,170,185,0.42)');
        drawEqGlyph(ei, r2.x + 26, r2.y + r2.h * 0.5, Math.round(11 + 5 * ek2), gcol);
        ctx.fillStyle = locked ? 'rgba(160,168,176,0.7)'
          : (has ? EQ_RAR[ee.r].light + '0.98)' : 'rgba(140,180,200,0.7)');
        ctx.font = 'bold ' + nf2 + 'px sans-serif';
        ctx.fillText(es2.name, r2.x + 60, r2.y + r2.h * 0.31);
        // 品质紧跟在名字后面（一小条，不抢位置）；有具名套装的把套名也挂上
        if (has) {
          var setNm = (ee.st !== undefined && ee.st !== null && ee.st >= 0) ? '·' + EQ_SETS[ee.st | 0].nm : '';
          ctx.font = sf2 + 'px sans-serif';
          ctx.fillStyle = EQ_RAR[ee.r].light + '0.72)';
          ctx.fillText(ro.name + setNm, r2.x + 66 + nf2 * 2, r2.y + r2.h * 0.31);
        }
        // 第二行专写「这件给了什么」：特性名 + 作用 + 数值（长按看全文）
        var afR = has ? eqAf(ei, ee) : null;
        ctx.font = 'bold ' + sf2 + 'px sans-serif';
        if (has && afR) {
          ctx.fillStyle = 'rgba(255,222,158,0.96)';
          ctx.fillText(afR.nm + ' · ' + afR.sh + afR.txt, r2.x + 60, r2.y + r2.h * 0.72);
        } else {
          ctx.fillStyle = has ? 'rgba(200,225,232,0.6)' : 'rgba(110,150,175,0.45)';
          ctx.font = sf2 + 'px sans-serif';
          ctx.fillText(has ? '无特性（稀有起才有）' : '未装配', r2.x + 60, r2.y + r2.h * 0.72);
        }
        // 数值
        ctx.textAlign = 'right';
        ctx.fillStyle = has ? 'rgba(240,255,255,0.96)' : 'rgba(120,160,190,0.5)';
        ctx.font = 'bold ' + Math.round(13 + 9 * ek2) + 'px sans-serif';
        ctx.fillText(ro.txt, r2.x + r2.w - 176, r2.y + r2.h * 0.36);
        // 成本 / 状态
        ctx.font = sf2 + 'px sans-serif';
        if (pend) {
          ctx.fillStyle = 'rgba(130,255,228,0.95)';
          ctx.fillText('待裁决', r2.x + r2.w - 176, r2.y + r2.h * 0.73);
        } else if (locked) {
          ctx.fillStyle = 'rgba(255,206,120,0.8)';
          ctx.fillText('已锁定', r2.x + r2.w - 176, r2.y + r2.h * 0.73);
        } else {
          ctx.fillStyle = can2 ? 'rgba(255,225,170,0.92)' : 'rgba(150,140,120,0.5)';
          ctx.fillText('洗 ◈' + cost2 + (lkN2 > 0 ? ' (锁+' + (lkN2 * EQ_LOCK_COST) + ')' : ''), r2.x + r2.w - 176, r2.y + r2.h * 0.73);
        }
        // 升级按钮：这件装备自己的等级，锁按钮左边一格
        if (has) {
          var upR2 = eqUpRect(ei);
          var elv = eqLvOf(ei), upC = eqUpCost(ei), maxed = elv >= EQ_MAX_LV;
          var canUp = !maxed && meta.cores >= upC;
          ctx.fillStyle = maxed ? 'rgba(52,74,66,0.34)' : 'rgba(24,64,72,0.58)';
          roundRect(upR2.x, upR2.y, upR2.w, upR2.h, 7, ctx.fillStyle);
          ctx.strokeStyle = maxed ? 'rgba(150,215,190,0.32)'
            : (canUp ? 'rgba(120,255,225,' + (0.55 + 0.35 * Math.sin(time * 4)) + ')' : 'rgba(110,150,150,0.35)');
          ctx.lineWidth = 2;
          ctx.strokeRect(upR2.x, upR2.y, upR2.w, upR2.h);
          ctx.textAlign = 'center';
          ctx.fillStyle = maxed ? 'rgba(170,225,205,0.8)' : 'rgba(195,255,240,0.96)';
          ctx.font = 'bold ' + Math.round(11 + 4 * ek2) + 'px sans-serif';
          ctx.fillText('Lv ' + elv + (maxed ? '' : ' ↑'), upR2.x + upR2.w / 2, upR2.y + upR2.h * 0.34);
          ctx.font = Math.round(9 + 4 * ek2) + 'px sans-serif';
          ctx.fillStyle = canUp ? 'rgba(255,228,175,0.92)' : 'rgba(150,140,120,0.5)';
          ctx.fillText(maxed ? '满级' : '◈' + upC, upR2.x + upR2.w / 2, upR2.y + upR2.h * 0.74);
        }
        // 锁按钮：一把小锁，锁上变金色
        var lkR = eqLockRect(ei);
        var lcx = lkR.x + lkR.w / 2, lcy = lkR.y + lkR.h / 2;
        ctx.strokeStyle = locked ? 'rgba(255,214,140,0.95)' : 'rgba(120,155,170,0.55)';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.arc(lcx, lcy - 7, 7, Math.PI, TAU);
        ctx.stroke();
        ctx.fillStyle = locked ? 'rgba(255,206,120,0.9)' : 'rgba(92,124,138,0.5)';
        ctx.fillRect(lcx - 11, lcy - 2, 22, 16);
        if (locked) {
          ctx.fillStyle = 'rgba(120,70,10,0.9)';
          ctx.beginPath();
          ctx.arc(lcx, lcy + 6, 3.4, 0, TAU);
          ctx.fill();
        }
      }

      // 下：洗练结果对比（有候选就显示新旧 + 两个按钮）
      var dr2 = eqDetailRect();
      var pi = eqPendIndex();
      if (pi < 0) {
        ctx.fillStyle = 'rgba(30,58,72,0.28)';
        roundRect(dr2.x, dr2.y, dr2.w, dr2.h, 10, ctx.fillStyle);
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(178,212,220,0.8)';
        ctx.font = Math.round(11 + 9 * eqK()) + 'px sans-serif';
        ctx.fillText('点部位洗练 → 只在当前品质区间里抬数值，换品质靠掉落', dr2.x + 16, dr2.y + dr2.h / 2);
        // 空着的按钮位，给个淡淡的轮廓暗示这里会出现按钮
        ctx.strokeStyle = 'rgba(110,175,180,0.18)';
        ctx.lineWidth = 2;
        var kr0 = eqKeepRect(), tr0 = eqTakeRect();
        roundRect(kr0.x, kr0.y, kr0.w, kr0.h, 8, 'rgba(40,70,80,0.16)');
        roundRect(tr0.x, tr0.y, tr0.w, tr0.h, 8, 'rgba(40,70,80,0.16)');
      } else {
        var pS = EQ_SLOTS[pi];
        var oldR = eqReadout(pi, meta.eq[pi]);
        // 候选按「采用之后」的口径算：等级和副本倍率都会留在这件上，
        // 不然紫件洗出来会跟蓝件显示同一个数字，玩家以为白花了钱
        var curEq2 = meta.eq[pi] || {};
        var newR = eqReadout(pi, {
          v: eqPending[pi].v, r: eqPending[pi].r,
          lv: curEq2.lv || 0, q: curEq2.q || 1
        });
        ctx.fillStyle = 'rgba(22,62,76,0.62)';
        roundRect(dr2.x, dr2.y, dr2.w, dr2.h, 10, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(120,255,225,0.5)';
        ctx.lineWidth = 2;
        ctx.strokeRect(dr2.x, dr2.y, dr2.w, dr2.h);
        ctx.textBaseline = 'middle';
        // 左：部位名
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(190,240,250,0.95)';
        ctx.font = 'bold ' + Math.round(12 + 9 * eqK()) + 'px sans-serif';
        ctx.fillText(pS.name, dr2.x + 16, dr2.y + dr2.h / 2);
        // 中：旧属性（灰，带删除感）
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(150,168,178,0.75)';
        ctx.font = Math.round(11 + 8 * eqK()) + 'px sans-serif';
        var oldTxt = '原 ' + (oldR.name ? oldR.name + ' ' : '') + oldR.txt;
        ctx.fillText(oldTxt, dr2.x + dr2.w * 0.44, dr2.y + dr2.h / 2);
        // 箭头
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(140,220,235,0.8)';
        ctx.font = 'bold ' + Math.round(13 + 9 * eqK()) + 'px sans-serif';
        ctx.fillText('→', dr2.x + dr2.w * 0.50, dr2.y + dr2.h / 2);
        // 右：新属性（彩色，高亮）
        ctx.textAlign = 'right';
        ctx.fillStyle = newR.col;
        ctx.font = 'bold ' + Math.round(13 + 9 * eqK()) + 'px sans-serif';
        var newTxt = '新 ' + (newR.name ? newR.name + ' ' : '') + newR.txt;
        ctx.fillText(newTxt, dr2.x + dr2.w - 16, dr2.y + dr2.h / 2);
        // 两个按钮
        var kr = eqKeepRect(), tr = eqTakeRect();
        ctx.fillStyle = 'rgba(56,84,96,0.5)';
        roundRect(kr.x, kr.y, kr.w, kr.h, 8, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(140,180,195,0.5)';
        ctx.lineWidth = 2;
        ctx.strokeRect(kr.x, kr.y, kr.w, kr.h);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(200,222,232,0.9)';
        ctx.font = 'bold ' + Math.round(11 + 8 * eqK()) + 'px sans-serif';
        ctx.fillText('保留原属性', kr.x + kr.w / 2, kr.y + kr.h / 2);

        ctx.fillStyle = 'rgba(30,124,110,0.55)';
        roundRect(tr.x, tr.y, tr.w, tr.h, 8, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(120,255,225,0.75)';
        ctx.lineWidth = 2;
        ctx.strokeRect(tr.x, tr.y, tr.w, tr.h);
        ctx.fillStyle = 'rgba(205,255,242,0.98)';
        ctx.fillText('采用新属性', tr.x + tr.w / 2, tr.y + tr.h / 2);
        // 还有几个在排队
        var pc = eqPendCount();
        if (pc > 1) {
          ctx.textAlign = 'right';
          ctx.fillStyle = 'rgba(180,225,235,0.6)';
          ctx.font = Math.round(10 + 7 * eqK()) + 'px sans-serif';
          ctx.fillText('还有 ' + (pc - 1) + ' 个待裁决', dr2.x + dr2.w - 4, dr2.y - 14);
        }
      }

      // 背包：12 格 = 待穿的掉落装备，点一下直接上身
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(150,205,200,0.75)';
      ctx.font = 'bold ' + Math.round(12 + 10 * eqK()) + 'px sans-serif';
      ctx.fillText('背包 ' + meta.bag.length + ' / ' + BAG_MAX, eqBagRect(0).x, eqBagRect(0).y - 11 * eqK());
      for (var bi = 0; bi < 12; bi++) {
        var bR = eqBagRect(bi);
        var it2 = meta.bag[bi];
        var hasIt = !!it2;
        ctx.fillStyle = hasIt ? EQ_RAR[it2.r].col + '0.22)' : 'rgba(26,46,54,0.30)';
        roundRect(bR.x, bR.y, bR.w, bR.h, 8, ctx.fillStyle);
        ctx.strokeStyle = hasIt ? EQ_RAR[it2.r].light + '0.85)' : 'rgba(110,175,180,0.28)';
        ctx.lineWidth = hasIt ? 2.5 : 2;
        ctx.strokeRect(bR.x, bR.y, bR.w, bR.h);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        if (hasIt) {
          // 套装色条：横屏小格放不下徽记，保留色条标套
          if (it2.st !== undefined && it2.st !== null && it2.st >= 0) {
            ctx.fillStyle = EQ_SETS[it2.st | 0].col + '0.95)';
            ctx.fillRect(bR.x + 3, bR.y + 4, 4, bR.h - 8);
          }
          var afB = eqAf(it2.slot, it2), ek3 = eqK();
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          // 部位名
          ctx.fillStyle = EQ_RAR[it2.r].light + '1)';
          ctx.font = 'bold ' + Math.round(9 + 6 * ek3) + 'px sans-serif';
          ctx.fillText(EQ_SLOTS[it2.slot].name, bR.x + 12, bR.y + bR.h * 0.27);
          // 品质 + 这件自己升到的等级
          ctx.fillStyle = 'rgba(215,235,238,0.78)';
          ctx.font = Math.round(8 + 3.5 * ek3) + 'px sans-serif';
          ctx.fillText(EQ_RAR[it2.r].name + ((it2.lv || 0) > 0 ? ' Lv' + it2.lv : '') + (afB ? '·' + afB.nm : ''),
            bR.x + 12, bR.y + bR.h * 0.54);
          // 数值（副本件带一个 ◆ 标）
          ctx.fillStyle = 'rgba(245,255,255,0.95)';
          ctx.font = 'bold ' + Math.round(9 + 5 * ek3) + 'px sans-serif';
          ctx.fillText(eqReadout(it2.slot, it2).txt + (it2.q > 1 ? ' ◆' : ''), bR.x + 12, bR.y + bR.h * 0.84);
          // 和身上那件比：↑ 更好、↓ 更差
          var curV = eqOne(it2.slot, meta.eq[it2.slot]);
          var newV = eqOne(it2.slot, it2);
          var difV = newV - curV;
          var u2 = EQ_SLOTS[it2.slot].unit;
          var dvTxt = Math.abs(difV) < 1e-4 ? '=' :
            ((difV > 0 ? '↑' : '↓') + (u2 === 'pct' ? Math.round(Math.abs(difV) * 100) + '%' : Math.round(Math.abs(difV))));
          ctx.textAlign = 'right';
          ctx.fillStyle = difV > 1e-4 ? 'rgba(130,255,190,0.95)'
            : (difV < -1e-4 ? 'rgba(255,140,130,0.92)' : 'rgba(160,190,200,0.6)');
          ctx.font = 'bold ' + Math.round(9 + 5 * ek3) + 'px sans-serif';
          ctx.fillText(dvTxt, bR.x + bR.w - 7, bR.y + bR.h * 0.84);
          // 分解按钮：只是「提出申请」，还要在浮层里点确认才算真的分解
          var scR = eqScrapRect(bi);
          ctx.fillStyle = 'rgba(30,56,64,0.75)';
          roundRect(scR.x, scR.y, scR.w, scR.h, 5, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(255,206,120,0.45)';
          ctx.lineWidth = 1.2;
          ctx.strokeRect(scR.x, scR.y, scR.w, scR.h);
          ctx.fillStyle = 'rgba(255,214,150,0.95)';
          ctx.font = 'bold ' + Math.round(8 + 4 * ek3) + 'px sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText('分解', scR.x + scR.w / 2, scR.y + scR.h / 2);
          ctx.textAlign = 'left';
        } else {
          ctx.fillStyle = 'rgba(100,140,150,0.35)';
          ctx.font = '20px sans-serif';
          ctx.fillText('空', bR.x + bR.w / 2, bR.y + bR.h / 2);
        }
      }

      // 一键洗练：跳过已锁定的和已经有待裁决的
      var okR = eqOneKeyRect();
      var lockCount = 0, pendCount = eqPendCount();
      for (var lc = 0; lc < 6; lc++) if (meta.eqLock[lc]) lockCount++;
      ctx.fillStyle = 'rgba(60,140,120,0.24)';
      roundRect(okR.x, okR.y, okR.w, okR.h, 12, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(130,240,210,0.45)';
      ctx.lineWidth = 2;
      ctx.strokeRect(okR.x, okR.y, okR.w, okR.h);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(190,255,235,0.95)';
      ctx.font = 'bold 20px sans-serif';
      ctx.fillText('一键洗练', okR.x + okR.w / 2 - 12, okR.y + okR.h / 2);
      ctx.font = '14px sans-serif';
      ctx.fillStyle = 'rgba(190,255,235,0.75)';
      ctx.fillText('锁' + lockCount, okR.x + okR.w - 20, okR.y + okR.h / 2 + 1);

      // 一键最优：比数字太累了，直接按「实际数值最高的」穿满六个部位
      var bsR = eqBestRect();
      ctx.fillStyle = 'rgba(70,110,150,0.26)';
      roundRect(bsR.x, bsR.y, bsR.w, bsR.h, 12, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(150,210,255,0.45)';
      ctx.lineWidth = 2;
      ctx.strokeRect(bsR.x, bsR.y, bsR.w, bsR.h);
      ctx.fillStyle = 'rgba(205,235,255,0.96)';
      ctx.font = 'bold 24px sans-serif';
      ctx.fillText('一键最优', bsR.x + bsR.w / 2, bsR.y + bsR.h / 2);

      // 洗练飘字
      if (eqToast.t > 0) {
        var fade2 = Math.min(1, eqToast.t * 2);
        ctx.globalAlpha = fade2;
        ctx.fillStyle = eqToast.col;
        ctx.font = 'bold 26px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(eqToast.txt, W / 2, H * 0.492);
        ctx.globalAlpha = 1;
      }
      // 长按详情（最上层）
      drawEqTip();
      // 分解确认浮层，压在长按详情上面
      drawScrapAsk();

      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* 分解确认：点「分解」只算提出申请，这里再问一句，点确认才真的拆 */
    function drawScrapAsk() {
      if (!scrapAsk) return;
      var it = meta.bag[scrapAsk.i];
      if (!it) { scrapAsk = null; return; }
      var bx2 = scrapBoxRect();
      ctx.fillStyle = 'rgba(6,16,22,0.86)';
      roundRect(bx2.x, bx2.y, bx2.w, bx2.h, 14, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(255,196,120,0.75)';
      ctx.lineWidth = 2;
      ctx.strokeRect(bx2.x, bx2.y, bx2.w, bx2.h);
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,226,178,0.98)';
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText('分解 · ' + EQ_SLOTS[it.slot].name + ' ' + EQ_RAR[it.r].name, bx2.x + bx2.w / 2, bx2.y + 44);
      ctx.fillStyle = 'rgba(190,236,232,0.9)';
      ctx.font = '20px sans-serif';
      ctx.fillText('回收 ◈' + scrapValue(it) + '，拆了就没了', bx2.x + bx2.w / 2, bx2.y + 76);
      var yR = scrapYesRect(), nR = scrapNoRect();
      ctx.fillStyle = 'rgba(255,168,90,0.92)';
      roundRect(yR.x, yR.y, yR.w, yR.h, 9, ctx.fillStyle);
      ctx.fillStyle = 'rgba(24,44,52,0.92)';
      roundRect(nR.x, nR.y, nR.w, nR.h, 9, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(180,210,220,0.4)';
      ctx.lineWidth = 1.6;
      ctx.strokeRect(nR.x, nR.y, nR.w, nR.h);
      ctx.fillStyle = 'rgba(30,20,10,0.96)';
      ctx.font = 'bold 24px sans-serif';
      ctx.fillText('确认分解', yR.x + yR.w / 2, yR.y + yR.h / 2 + 8);
      ctx.fillStyle = 'rgba(206,236,244,0.96)';
      ctx.fillText('取消', nR.x + nR.w / 2, nR.y + nR.h / 2 + 8);
      ctx.textAlign = 'left';
    }

    /* 长按弹出的装备详情：这件到底是什么、有几条特性、算不算套装 */
    var EQ_SLOT_DESC = ['子弹伤害', '防线耐久', '射击速度', '弹体强度', '开局能量', '大招充能'];
    function drawEqTip() {
      if (!eqTip) return;
      var kind = eqTip.kind, i = eqTip.i;
      var slot = i, e = meta.eq[i], fromBag = false;
      if (kind === 'bag' || kind === 'scrap') {
        var it = meta.bag[i];
        if (!it) return;
        slot = it.slot; e = it; fromBag = true;
      }
      var has = !!(e && e.r >= 0 && e.v > 0);
      var pw = W * 0.86, ph = Math.max(470, Math.min(566, H - 24));
      var px = (W - pw) / 2, py = H * 0.04;
      ctx.globalAlpha = Math.min(1, eqTip.t * 2.2);
      ctx.fillStyle = 'rgba(6,22,28,0.95)';
      roundRect(px, py, pw, ph, 22, ctx.fillStyle);
      ctx.strokeStyle = has ? EQ_RAR[e.r].light + '0.95)' : 'rgba(130,190,200,0.55)';
      ctx.lineWidth = 3;
      ctx.strokeRect(px, py, pw, ph);
      // 顶部一条品质色
      ctx.fillStyle = has ? EQ_RAR[e.r].col + '0.55)' : 'rgba(90,150,160,0.4)';
      ctx.fillRect(px + 18, py + 14, pw - 36, 3);

      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      var tx = px + 34, ty = py + 34;
      ctx.font = 'bold 34px sans-serif';
      ctx.fillStyle = has ? EQ_RAR[e.r].light + '1)' : 'rgba(170,205,215,0.9)';
      ctx.fillText(EQ_SLOTS[slot].name + (has ? ' · ' + EQ_RAR[e.r].name : ' · 空位') + (has && e.q > 1 ? ' ◆' : ''), tx, ty);
      if (has) {
        ctx.textAlign = 'right';
        ctx.font = 'bold 26px sans-serif';
        ctx.fillStyle = 'rgba(205,240,235,0.9)';
        ctx.fillText('Lv ' + (e.lv || 0) + ' / ' + EQ_MAX_LV, px + pw - 34, ty + 6);
        ctx.textAlign = 'left';
      }
      ty += 58;

      if (has) {
        ctx.font = '26px sans-serif';
        ctx.fillStyle = 'rgba(238,255,252,0.96)';
        var ro2 = eqReadout(slot, e);
        var s1txt = '主属性   ' + ro2.txt + '  ' + EQ_SLOT_DESC[slot] + (e.q > 1 ? '  ◆强化' : '');
        ctx.fillText(s1txt, tx, ty);
        // 这件能洗到多高：品质自己的区间，洗练跨不过去
        var w1 = ctx.measureText(s1txt).width;
        ctx.font = '19px sans-serif';
        ctx.fillStyle = 'rgba(160,212,222,0.78)';
        ctx.fillText('　洗练区间 ' + eqBandText(slot, e), tx + w1, ty + 5);
        ty += 50;
        var af2 = eqAf(slot, e);
        if (af2) {
          ctx.fillStyle = 'rgba(255,222,150,0.98)';
          ctx.fillText('特  性   ' + af2.nm + ' · ' + af2.ds + ' ' + af2.txt + (e.q > 1 ? '（已含副本强化）' : ''), tx, ty);
        } else {
          ctx.fillStyle = 'rgba(150,182,192,0.65)';
          ctx.font = '24px sans-serif';
          ctx.fillText('特  性   无（稀有以上才带特性）', tx, ty);
          ctx.font = '26px sans-serif';
        }
        ty += 50;
      } else {
        ctx.fillStyle = 'rgba(170,205,215,0.8)';
        ctx.font = '24px sans-serif';
        ctx.fillText('这个部位还空着。', tx, ty);
        ty += 40;
        ctx.fillStyle = 'rgba(150,185,195,0.62)';
        ctx.fillText('背包里有同部位的装备，点一下就能装上。', tx, ty);
        ty += 48;
      }

      // 全身合计：单看一件数字没意义，得知道「这一身加起来我现在是多少」
      ctx.font = '24px sans-serif';
      ctx.fillStyle = 'rgba(150,196,208,0.8)';
      ctx.fillText('全身合计', tx, ty);
      ty += 34;
      var cl = [];
      var dv = eqVal('dmg'), rv = eqVal('rate'), bv = eqVal('bullet');
      var gv = eqVal('guard'), ev = eqVal('energy'), uv = eqVal('ult');
      if (dv) cl.push('伤害 +' + Math.round(dv * 100) + '%');
      if (rv) cl.push('射速 +' + Math.round(rv * 100) + '%');
      if (bv) cl.push('弹体 +' + Math.round(bv * 100) + '%');
      if (gv) cl.push('防线 +' + Math.round(gv));
      if (ev) cl.push('开局能量 +' + Math.round(ev));
      if (uv) cl.push('大招 +' + Math.round(uv * 100) + '%');
      ctx.font = '23px sans-serif';
      ctx.fillStyle = 'rgba(222,244,248,0.92)';
      if (cl.length === 0) {
        ctx.fillText('（身上还没装备）', tx, ty);
        ty += 32;
      } else {
        for (var ci2 = 0; ci2 < cl.length; ci2++) {
          if (ci2 > 0 && ci2 % 3 === 0) { ty += 32; }
          ctx.fillText(cl[ci2], tx + (ci2 % 3) * 250, ty);
        }
        ty += 34;
      }
      var afAll = eqAffixSum();
      var afLine = [];
      if (afAll.pierce) afLine.push('穿透 +' + afAll.pierce);
      if (afAll.spread) afLine.push('散射 +' + afAll.spread);
      if (afAll.dmg) afLine.push('威力 +' + Math.round(afAll.dmg * 100) + '%');
      if (afAll.rate) afLine.push('射速 +' + Math.round(afAll.rate * 100) + '%');
      if (afAll.hp) afLine.push('血量 +' + Math.round(afAll.hp * 100) + '%');
      if (afAll.guard) afLine.push('防线 +' + Math.round(afAll.guard));
      if (afAll.energy) afLine.push('能量 +' + Math.round(afAll.energy));
      if (afAll.ultneed) afLine.push('大招需求 −' + Math.round(Math.min(0.45, afAll.ultneed) * 100) + '%');
      if (afAll.ultdur) afLine.push('大招持续 +' + Math.round(afAll.ultdur * 100) + '%');
      if (afLine.length) {
        ctx.font = '20px sans-serif';
        ctx.fillStyle = 'rgba(255,222,158,0.92)';
        var showN = Math.min(8, afLine.length);
        for (var ai2 = 0; ai2 < showN; ai2++) {
          if (ai2 > 0 && ai2 % 4 === 0) ty += 30;
          ctx.fillText(afLine[ai2], tx + (ai2 % 4) * 190, ty);
        }
        if (afLine.length > 8) {
          ctx.fillStyle = 'rgba(255,222,158,0.55)';
          ctx.fillText('+' + (afLine.length - 8), tx + 3 * 190 + 150, ty);
        }
        ty += 36;
      }

      // 套装：把「几件触发」直接写在阈值上，一眼知道还差几件
      var sb = eqSetBonus();
      var sbR = (sb.n >= 3) ? sb.rar : (has ? (e.r | 0) : 0);
      var QTHR = [0.04, 0.09, 0.15];      // 3 / 5 / 6 件的底数，每高一档品质再 +3%
      ctx.font = '21px sans-serif';
      ctx.fillStyle = (sb.n >= 3) ? EQ_RAR[sb.rar].light + '0.98)' : 'rgba(160,196,205,0.75)';
      var qTxt = '品质共鸣  3件 +' + Math.round((QTHR[0] + sbR * 0.03) * 100) + '%'
        + '　5件 +' + Math.round((QTHR[1] + sbR * 0.03) * 100) + '%'
        + '　6件 +' + Math.round((QTHR[2] + sbR * 0.03) * 100) + '%';
      qTxt += (sb.n >= 3)
        ? ('　·　当前 ' + EQ_RAR[sb.rar].name + ' ' + sb.n + ' 件 → 全属性 +' + Math.round(sb.add * 100) + '%')
        : ('　·　当前最多同品质 ' + (sb.n || 0) + ' 件，还差 ' + (3 - (sb.n || 0)) + ' 件');
      ctx.fillText(qTxt, tx, ty);
      ty += 32;

      var nsB = eqNamedSet();
      var setSid = -1, setN = 0;
      if (nsB.list.length) { setSid = nsB.list[0].id; setN = nsB.list[0].n; }
      else if (has && e.st !== undefined && e.st !== null && e.st >= 0) { setSid = e.st | 0; setN = 1; }
      ctx.font = '20px sans-serif';
      if (setSid < 0) {
        ctx.fillStyle = 'rgba(160,196,205,0.62)';
        ctx.fillText('同名套装  同套 3 件开数值、5 件开机制、6 件再质变', tx, ty);
      } else {
        var sd2 = EQ_SETS[setSid];
        ctx.fillStyle = sd2.col + '1)';
        var needTxt = (setN < 3) ? ('还差 ' + (3 - setN) + ' 件触发第一档')
          : (setN < 5 ? ('再凑 ' + (5 - setN) + ' 件开机制档')
            : (setN < 6 ? ('再凑 ' + (6 - setN) + ' 件到质变档') : '三档全开'));
        ctx.fillText('套装 ' + sd2.nm + ' ' + setN + '/6 件　·　' + needTxt, tx, ty);
        // 阈值明细单列一行：3 件 / 5 件 / 6 件各给什么，写死在牌上才不会猜
        ty += 26;
        ctx.font = '18px sans-serif';
        ctx.fillStyle = sd2.col + '0.95)';
        var stxt = eqSetTierShort(setSid);
        ctx.fillText(stxt.length > 46 ? stxt.slice(0, 45) + '…' : stxt, tx, ty);
      }
      ty += 30;

      // 成本
      if (has && !fromBag) {
        ctx.font = '23px sans-serif';
        ctx.fillStyle = 'rgba(185,212,222,0.78)';
        ctx.fillText('升级 ◈' + (eqLvOf(slot) >= EQ_MAX_LV ? '—' : eqUpCost(slot))
          + '      洗练 ◈' + eqCostOf(slot)
          + (meta.eqLock[slot] ? '（已锁）' : ''), tx, ty);
      } else if (has && fromBag) {
        ctx.font = '23px sans-serif';
        ctx.fillStyle = 'rgba(185,212,222,0.78)';
        ctx.fillText('分解可得 ◈' + scrapValue(e), tx, ty);
      }
      ty += 44;
      ctx.textAlign = 'center';
      ctx.font = '20px sans-serif';
      ctx.fillStyle = 'rgba(130,170,182,0.55)';
      ctx.fillText('松手关闭 · 点一下 = 操作这份装备', W / 2, py + ph - 34);
      ctx.globalAlpha = 1;
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }
    /* ================= 资源退回（recycle） ================= */
    // 强化过的东西都在这一张表里：科技 5 行 + 机体 1 行 + 装备 6 行
    function recycleItems() {
      var list = [];
      for (var i = 0; i < TECH.length; i++) {
        var t = TECH[i], lvT = meta.tech[t.id] || 0;
        list.push({
          kind: 'tech', id: t.id, i: i, name: t.name + ' · ' + t.pw,
          lv: lvT, max: t.max, spent: techSpentOf(t)
        });
      }
      var sh = SHIPS[meta.ship] || SHIPS[0];
      list.push({
        kind: 'ship', id: meta.ship, i: meta.ship, name: '机体 · ' + sh.name,
        lv: shipLvOf(meta.ship), max: SHIP_MAX_LV, spent: shipSpentOf(meta.ship)
      });
      for (var e = 0; e < EQ_SLOTS.length; e++) {
        var it = meta.eq[e], lvE = eqLvOf(e);
        var has = it && it.r >= 0 && it.v > 0;
        list.push({
          kind: 'eq', id: e, i: e,
          name: EQ_SLOTS[e].name + (has ? ' · ' + (EQ_RAR[it.r] || EQ_RAR[0]).name : ' · 空位'),
          lv: lvE, max: EQ_MAX_LV, spent: eqSpentOf(e)
        });
      }
      return list;
    }
    function recycleDo(it) {
      if (it.kind === 'tech') return resetTech(it.id);
      if (it.kind === 'ship') return resetShip(it.i);
      return resetEq(it.i);
    }
    function pageRecycle() {
      var ctR = homeCT(), chR = homeCH();
      zsRibbon('资 源 退 回', ctR + chR * 0.049, { fs: 22 });
      var back = recycleBackRect();
      zsBtn(back, '‹ 返 回', { tone: 'blue', fs: 18 });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(175,212,212,0.75)';
      ctx.font = '16px sans-serif';
      ctx.fillText('退回该项强化投入的 80%，等级清零（剩下 20% 是手续费）', W / 2, ctR + chR * 0.116);

      var items = recycleItems();
      for (var i = 0; i < items.length; i++) {
        var it = items[i], r = recycleRowRect(i);
        var can = it.lv > 0, rf = refund80(it.spent);
        zsCard(r, 10, {
          c1: can ? 'rgba(196,150,84,0.30)' : 'rgba(58,80,90,0.22)',
          c2: 'rgba(8,24,30,0.66)',
          stroke: can ? 'rgba(255,205,140,0.52)' : 'rgba(120,150,160,0.28)'
        });
        var rkR = Math.max(0.74, Math.min(1, r.h / 62));
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = can ? 'rgba(246,253,250,0.98)' : 'rgba(150,180,185,0.62)';
        ctx.font = 'bold ' + Math.round(12 + 11 * rkR) + 'px sans-serif';
        ctx.fillText(it.name.length > 12 ? it.name.slice(0, 12) + '…' : it.name, r.x + 16, r.y + r.h * 0.32);
        ctx.fillStyle = can ? 'rgba(255,214,150,0.92)' : 'rgba(140,170,175,0.5)';
        ctx.font = Math.round(10 + 8 * rkR) + 'px sans-serif';
        ctx.fillText(can
          ? 'Lv ' + it.lv + '/' + it.max + '　投 ◈' + it.spent + ' → 退 ◈' + rf
          : 'Lv 0　还没强化', r.x + 16, r.y + r.h * 0.71);
        if (can) {
          var bwR = Math.min(96, r.w * 0.14), bhR = Math.max(28, r.h * 0.52);
          var bb = { x: r.x + r.w - bwR - 12, y: r.y + (r.h - bhR) / 2, w: bwR, h: bhR };
          zsBtn(bb, '退 回', { tone: 'gold', fs: Math.round(11 + 6 * rkR) });
        } else {
          ctx.textAlign = 'right';
          ctx.fillStyle = 'rgba(140,168,172,0.45)';
          ctx.font = Math.round(10 + 6 * rkR) + 'px sans-serif';
          ctx.fillText('未强化', r.x + r.w - 16, r.y + r.h * 0.5);
        }
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 科技（tech） ================= */
    function pageTech() {
      // 页头：原来直接从第一行开始，翻进来没有「这是哪一页」的锚
      zsRibbon('科 技 强 化', homeCT() + homeCH() * 0.058);

      var TECH_TINT = {
        gun: '255,168,110', cd: '120,215,255', hull: '160,235,190', mag: '190,165,255', energy: '255,220,130'
      };
      for (var i = 0; i < TECH.length; i++) {
        var t = TECH[i];
        var r = techRect(i);
        var cur = meta.tech[t.id];
        var maxed = cur >= t.max;
        var cost = techCost(t);
        var canBuy = !maxed && meta.cores >= cost;
        var tt = TECH_TINT[t.id] || '120,215,255';

        zsCard(r, 12, {
          c1: maxed ? 'rgba(66,205,155,0.60)' : 'rgba(' + tt + ',0.58)',
          c2: 'rgba(8,26,32,0.64)',
          stroke: maxed ? 'rgba(150,240,205,0.65)' : 'rgba(' + tt + ',0.62)'
        });
        // 左：方牌图标（它的升级行就是「图标方牌 + 名称 + 数值 + 右边一颗绿胶囊」）
        var chS = r.h * 0.60, rk2 = Math.min(1, r.h / 44);
        var TCHIP = { gun: '✦', cd: '⏱', hull: '◈', mag: '◎', energy: '⚡' };
        zsChip({ x: r.x + 14, y: r.y + (r.h - chS) / 2, w: chS, h: chS }, TCHIP[t.id] || '◈', tt, { gs: 0.46 });

        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = maxed ? 'rgba(185,255,228,0.98)' : 'rgba(232,255,250,0.98)';
        ctx.font = 'bold ' + Math.round(16 + 9 * rk2) + 'px sans-serif';
        ctx.fillText(t.name, r.x + 14 + chS + 14, r.y + r.h * 0.32);

        var val2 = t.per * cur;
        var valTxt2 = t.id === 'gun' ? '伤害 +' + Math.round(val2 * 100) + '%'
          : (t.id === 'cd' ? '间隔 ' + (val2 >= 0 ? '+' : '') + Math.round(val2 * 100) + '%'
            : (t.id === 'hull' ? '命数 +' + cur
              : (t.id === 'mag' ? '吸附 +' + Math.round(val2 * 100) + '%' : '能量 +' + val2)));
        ctx.fillStyle = 'rgba(' + tt + ',0.90)';
        ctx.font = Math.round(13 + 7 * rk2) + 'px sans-serif';
        ctx.fillText(valTxt2, r.x + 14 + chS + 14 + 118, r.y + r.h * 0.34);

        // 等级：五段小胶囊
        var segY = r.y + r.h * 0.72, segW = 26, segH = 9;
        uiSegBar(r.x + 14 + chS + 14, segY, t.max, cur, segW, segH, 'rgba(' + tt + ',0.95)');

        // 右：厚胶囊按钮（够钱绿、不够灰、满级金）
        var bw = 176, bh = r.h * 0.62;
        var br3 = { x: r.x + r.w - bw - 12, y: r.y + (r.h - bh) / 2, w: bw, h: bh };
        if (maxed) zsBtn(br3, '已 满 级', { tone: 'gold', fs: Math.round(15 + 6 * rk2) });
        else zsBtn(br3, '强化 ◈' + cost, { tone: canBuy ? 'green' : 'blue', fs: Math.round(15 + 6 * rk2) });
      }

      // 挂件行
      var gR = gearRect();
      zsCard(gR, 12, { c1: 'rgba(70,130,190,0.28)', c2: 'rgba(8,24,28,0.60)', stroke: 'rgba(150,200,245,0.45)' });
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(210,238,255,0.98)';
      var gk = Math.min(1, gR.h / 38);
      ctx.font = 'bold ' + Math.round(14 + 10 * gk) + 'px sans-serif';
      var gn = ['空槽', '高压罐', '稳定器', '增幅环'][meta.gear] || '空槽';
      ctx.fillText('挂件 · ' + gn, gR.x + 18, gR.y + gR.h * 0.52);
      ctx.font = Math.round(11 + 8 * gk) + 'px sans-serif';
      ctx.fillStyle = 'rgba(165,205,238,0.80)';
      ctx.fillText(meta.gear === 0 ? '不挂挂件' : '过载时长与能量收益提升', gR.x + 18 + 190 * gk, gR.y + gR.h * 0.54);
      // 切换键：小胶囊，比裸字更像能点的东西
      var swR = { x: gR.x + gR.w - 152, y: gR.y + gR.h * 0.18, w: 138, h: gR.h * 0.64 };
      zsBtn(swR, '切换 ▸', { tone: 'gold', fs: 19 });

      // 开局核心
      var cR = coreRect();
      var ck = coreSkin();
      zsCard(cR, 12, { c1: 'rgba(96,110,200,0.28)', c2: 'rgba(8,24,28,0.60)', stroke: 'rgba(180,195,255,0.45)' });
      ctx.textAlign = 'left';
      ctx.fillStyle = ck.col;
      var ckz = Math.min(1, cR.h / 38);
      ctx.font = 'bold ' + Math.round(14 + 10 * ckz) + 'px sans-serif';
      ctx.fillText('开局核心 · ' + ck.name, cR.x + 18, cR.y + cR.h * 0.52);
      ctx.font = Math.round(11 + 8 * ckz) + 'px sans-serif';
      ctx.fillStyle = 'rgba(190,210,250,0.82)';
      ctx.fillText('[' + ck.tag + '] ' + (ck.desc.length > 15 ? ck.desc.slice(0, 15) + '…' : ck.desc), cR.x + 18 + 230 * ckz, cR.y + cR.h * 0.54);
      var cwR = { x: cR.x + cR.w - 152, y: cR.y + cR.h * 0.18, w: 138, h: cR.h * 0.64 };
      zsBtn(cwR, '切换 ▸', { tone: 'blue', fs: 19 });

      // 战绩：三张独立小卡，比原来一大块里排三行数字更像战绩
      var sR = techStatRect();
      var st = [
        ['已通关', clearedStages() + ' / ' + MAX_STAGE, '140,235,215'],
        ['无尽最高', (meta.bestEndless || 0) + ' 波', '170,205,255'],
        ['最高分', String(best), '255,214,150']
      ];
      var sw2 = (sR.w - 16 * 2) / 3;
      for (var si2 = 0; si2 < 3; si2++) {
        var sxx = sR.x + si2 * (sw2 + 16);
        var sr2 = { x: sxx, y: sR.y, w: sw2, h: sR.h };
        zsCard(sr2, 10, { c1: 'rgba(' + st[si2][2] + ',0.34)', c2: 'rgba(8,26,32,0.66)', stroke: 'rgba(' + st[si2][2] + ',0.55)' });
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(160,210,208,0.72)';
        ctx.font = Math.round(12 + 7 * Math.min(1, sr2.h / 52)) + 'px sans-serif';
        ctx.fillText(st[si2][0], sr2.x + sr2.w / 2, sr2.y + sr2.h * 0.32);
        ctx.fillStyle = 'rgba(' + st[si2][2] + ',0.98)';
        ctx.font = 'bold ' + Math.round(18 + 12 * Math.min(1, sr2.h / 52)) + 'px sans-serif';
        ctx.fillText(st[si2][1], sr2.x + sr2.w / 2, sr2.y + sr2.h * 0.70);
      }

      // 技能图鉴入口：12 条流派各自怎么练、7 张基础、3 个终极都在这里
      var ce = codexEntryRect();
      zsCard(ce, 12, { c1: 'rgba(90,180,205,0.34)', c2: 'rgba(10,30,36,0.60)', stroke: 'rgba(160,230,245,0.55)' });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(222,250,255,0.98)';
      ctx.font = 'bold ' + Math.round(16 + 7 * Math.min(1, ce.h / 46)) + 'px sans-serif';
      ctx.fillText('技能图鉴 ▸', ce.x + ce.w / 2, ce.y + ce.h / 2);
      // 资源退回：一项一项退，退 80%
      var rcy = recycleEntryRect();
      zsCard(rcy, 12, { c1: 'rgba(200,150,86,0.32)', c2: 'rgba(12,28,30,0.62)', stroke: 'rgba(255,205,140,0.55)' });
      ctx.fillStyle = 'rgba(255,238,205,0.98)';
      ctx.font = 'bold ' + Math.round(16 + 7 * Math.min(1, rcy.h / 46)) + 'px sans-serif';
      ctx.fillText('资源退回 ▸', rcy.x + rcy.w / 2, rcy.y + rcy.h / 2);

      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 技能图鉴（codex） ================= */
    // 三个 tab：12 条流派（含 5 级路线）/ 7 张基础强化 / 3 个终极 + 3 张终极强化
    var codexTab = 0, codexSel = 0;
    // 图鉴（横屏）：返回条 + 四页签 + 内容区（按页签各自排版，全部落在内容区高度内）
    function codexBackRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.012, w: 150, h: ch * 0.066 };
    }
    function codexTabRect(i) {
      var ct = homeCT(), ch = homeCH();
      var w = (W - 80) / 4;
      return { x: 40 + i * w, y: ct + ch * 0.096, w: w, h: ch * 0.068 };
    }
    function codexCellRect(i) {
      var ct = homeCT(), ch = homeCH();
      var cols = 3, gapX = 20, gapY = ch * 0.010;
      var w = (W - 80 - gapX * 2) / 3, h = ch * 0.1025;
      return {
        x: 40 + (i % cols) * (w + gapX),
        y: ct + ch * 0.186 + Math.floor(i / cols) * (h + gapY),
        w: w, h: h
      };
    }
    function codexAt(x, y) {
      for (var i = 0; i < UPGRADES.length; i++) {
        if (inRect(codexCellRect(i), x, y)) return i;
      }
      return -1;
    }
    function codexDetailRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.645, w: W - 80, h: ch * 0.340 };
    }
    // 双列列表格：10 条基础强化 / 11 条终极卡都按 2 列铺
    function codexListRect(i) {
      var ct = homeCT(), ch = homeCH();
      var gapX = 20, w = (W - 80 - gapX) / 2, h = ch * 0.088, gap = ch * 0.010;
      return { x: 40 + (i % 2) * (w + gapX), y: ct + ch * 0.186 + Math.floor(i / 2) * (h + gap), w: w, h: h };
    }

    function pageCodex() {
      var ct = homeCT(), ch = homeCH();
      var bk = codexBackRect();
      ctx.fillStyle = 'rgba(40,80,80,0.30)';
      roundRect(bk.x, bk.y, bk.w, bk.h, 10, ctx.fillStyle);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(190,240,235,0.9)';
      ctx.font = '20px sans-serif';
      ctx.fillText('← 返回', bk.x + bk.w / 2, bk.y + bk.h / 2);
      ctx.fillStyle = 'rgba(230,255,250,0.96)';
      ctx.font = 'bold 26px sans-serif';
      ctx.fillText('技能图鉴', W / 2, bk.y + bk.h / 2);

      for (var ti = 0; ti < 4; ti++) {
        var tr = codexTabRect(ti);
        var on = codexTab === ti;
        ctx.fillStyle = on ? 'rgba(40,150,135,0.30)' : 'rgba(26,48,54,0.30)';
        roundRect(tr.x, tr.y, tr.w, tr.h, 8, ctx.fillStyle);
        if (on) { ctx.strokeStyle = 'rgba(120,230,205,0.55)'; ctx.lineWidth = 2; ctx.strokeRect(tr.x + 1, tr.y + 1, tr.w - 2, tr.h - 2); }
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = on ? 'rgba(190,255,240,0.98)' : 'rgba(130,175,180,0.72)';
        ctx.font = (on ? 'bold ' : '') + '19px sans-serif';
        ctx.fillText(ti === 0 ? '流派 12' : (ti === 1 ? '基础强化 10' : (ti === 2 ? '终极 8+3' : '融合 6')),
          tr.x + tr.w / 2, tr.y + tr.h / 2);
      }

      if (codexTab === 0) {
        // ---- 12 个流派格（3 列 × 4 行）----
        var ck = Math.max(0.78, Math.min(1, (ch * 0.1025) / 52));
        for (var i = 0; i < UPGRADES.length; i++) {
          var u = UPGRADES[i], r = codexCellRect(i);
          var sel = i === codexSel;
          var cs = CARD_STYLE[i] || CARD_STYLE[0];
          ctx.fillStyle = sel ? 'rgba(40,120,110,0.34)' : 'rgba(24,46,54,0.34)';
          roundRect(r.x, r.y, r.w, r.h, 10, ctx.fillStyle);
          if (sel) {
            ctx.strokeStyle = cs.line;
            ctx.lineWidth = 3;
            ctx.strokeRect(r.x, r.y, r.w, r.h);
          }
          drawGlyph(u.id, r.x + r.w * 0.155, r.y + r.h * 0.5, r.h * 0.42, 0.9, cs.line);
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.fillStyle = 'rgba(235,255,250,0.96)';
          ctx.font = 'bold ' + Math.round(24 * ck) + 'px sans-serif';
          ctx.fillText(u.name, r.x + r.w * 0.335, r.y + r.h * 0.36);
          ctx.font = Math.round(16 * ck) + 'px sans-serif';
          ctx.fillStyle = 'rgba(160,205,205,0.8)';
          ctx.fillText(u.tag + '　' + (lv[u.id] || 0) + '/' + MAX_LV, r.x + r.w * 0.335, r.y + r.h * 0.68);
        }

        // ---- 选中流派的 5 级路线 ----
        var u2 = UPGRADES[codexSel] || UPGRADES[0];
        var dd = codexDetailRect();
        ctx.fillStyle = 'rgba(18,36,42,0.55)';
        roundRect(dd.x, dd.y, dd.w, dd.h, 12, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(110,180,180,0.30)';
        ctx.lineWidth = 2;
        ctx.strokeRect(dd.x, dd.y, dd.w, dd.h);

        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(235,255,250,0.98)';
        ctx.font = 'bold 25px sans-serif';
        ctx.fillText(u2.name + '　' + u2.tag, dd.x + 22, dd.y + dd.h * 0.14);
        ctx.font = '16px sans-serif';
        ctx.fillStyle = 'rgba(150,195,195,0.75)';
        ctx.fillText('每点一次升 1 级：第 3 级质变，第 5 级到终极形态', dd.x + 22, dd.y + dd.h * 0.29);

        // 5 级路线分两列排（左 1-3，右 4-5），高度稳落在详情卡内
        var colW = (dd.w - 44) / 2, stepY = dd.h * 0.19;
        for (var li = 0; li < u2.levels.length; li++) {
          var col = li < 3 ? 0 : 1;
          var row2 = li < 3 ? li : (li - 3);
          var lx = dd.x + 22 + col * colW;
          var ly2 = dd.y + dd.h * 0.45 + row2 * stepY;
          var isTurn = li === 2, isFinal = li === 4, isMax = (lv[u2.id] || 0) >= li + 1;
          var tagCol = isFinal ? 'rgba(215,180,255,0.95)'
            : (isTurn ? 'rgba(255,215,140,0.95)'
              : (isMax ? 'rgba(150,245,220,0.9)' : 'rgba(165,200,205,0.55)'));
          var txtCol = isFinal ? 'rgba(228,208,255,0.96)'
            : (isTurn ? 'rgba(255,232,180,0.96)'
              : (isMax ? 'rgba(195,245,232,0.88)' : 'rgba(160,195,200,0.58)'));
          ctx.textAlign = 'left';
          ctx.fillStyle = tagCol;
          ctx.font = 'bold 17px sans-serif';
          ctx.fillText('Lv' + (li + 1), lx, ly2);
          ctx.fillStyle = txtCol;
          ctx.font = (isTurn || isFinal) ? 'bold 19px sans-serif' : '18px sans-serif';
          ctx.fillText(u2.levels[li], lx + 54, ly2);
        }

      } else if (codexTab === 1) {
        // ---- 基础强化：14 条（两列 × 7 行；高度按条数自适应）----
        var nG = Math.max(GLOBAL_CARDS.length, 1);
        var gapXG = 20, wG = (W - 80 - gapXG) / 2, gapG = ch * 0.010;
        var rowsG = Math.ceil(nG / 2);
        var hG = Math.min(ch * 0.088, (ch * 0.72 - (rowsG - 1) * gapG) / rowsG);
        var gk = Math.max(0.78, Math.min(1, hG / 46));
        for (var gi = 0; gi < GLOBAL_CARDS.length; gi++) {
          var gc = GLOBAL_CARDS[gi];
          var gr = { x: 40 + (gi % 2) * (wG + gapXG), y: ct + ch * 0.186 + Math.floor(gi / 2) * (hG + gapG), w: wG, h: hG };
          var rr = RAR[gc.rar] || RAR.common;
          ctx.fillStyle = 'rgba(24,44,52,0.34)';
          roundRect(gr.x, gr.y, gr.w, gr.h, 10, ctx.fillStyle);
          ctx.strokeStyle = rr.line;
          ctx.lineWidth = 2;
          ctx.strokeRect(gr.x, gr.y, gr.w, gr.h);
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.fillStyle = rr.hi;
          ctx.font = 'bold ' + Math.round(19 * gk) + 'px sans-serif';
          ctx.fillText(gc.name, gr.x + 16, gr.y + gr.h * 0.5);
          ctx.fillStyle = 'rgba(185,215,220,0.85)';
          ctx.font = Math.round(15 * gk) + 'px sans-serif';
          ctx.fillText(gc.desc, gr.x + 150, gr.y + gr.h * 0.5);
          // 僚机卡在右侧显示这台炮台练到几级（三台各自独立升级）
          var wIdx = gc.id === 'g_wing' ? 0 : (gc.id === 'g_wing_burn' ? 1 : (gc.id === 'g_wing_rend' ? 2 : -1));
          if (wIdx >= 0) {
            ctx.textAlign = 'right';
            var wlvTxt = wingLv[wIdx] >= 3 ? '满级' : (wingLv[wIdx] + '/3');
            ctx.fillStyle = wingLv[wIdx] >= 3 ? 'rgba(255,228,150,0.98)' : (wingLv[wIdx] > 0 ? 'rgba(180,235,240,0.9)' : 'rgba(140,175,180,0.55)');
            ctx.font = 'bold ' + Math.round(17 * gk) + 'px sans-serif';
            ctx.fillText(wlvTxt, gr.x + gr.w - 14, gr.y + gr.h * 0.5);
            ctx.textAlign = 'left';
          }
        }
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(150,200,200,0.62)';
        ctx.font = '16px sans-serif';
        ctx.fillText('三张僚机卡各挂一台炮台（左 / 右 / 后），每张可升 3 级，3 级解锁终极形态', W / 2, ct + ch * 0.945);

      } else if (codexTab === 2) {
        // ---- 终极 8 张（两列 × 4 行）----
        var gapXU = 20, wU = (W - 80 - gapXU) / 2, hU = ch * 0.088, gapU = ch * 0.008;
        for (var ui = 0; ui < ULT.length; ui++) {
          var ut = ULT[ui];
          var ur = { x: 40 + (ui % 2) * (wU + gapXU), y: ct + ch * 0.186 + Math.floor(ui / 2) * (hU + gapU), w: wU, h: hU };
          ctx.fillStyle = 'rgba(50,35,70,0.34)';
          roundRect(ur.x, ur.y, ur.w, ur.h, 10, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(200,160,255,0.55)';
          ctx.lineWidth = 2;
          ctx.strokeRect(ur.x, ur.y, ur.w, ur.h);
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.fillStyle = 'rgba(230,205,255,0.98)';
          ctx.font = 'bold 19px sans-serif';
          ctx.fillText(ut.name, ur.x + 16, ur.y + ur.h * 0.30);
          ctx.fillStyle = 'rgba(200,180,225,0.82)';
          ctx.font = '15px sans-serif';
          ctx.fillText(ut.desc, ur.x + 16, ur.y + ur.h * 0.70);
          if (ultType === ui) {
            ctx.textAlign = 'right';
            ctx.fillStyle = 'rgba(190,255,235,0.9)';
            ctx.font = 'bold 16px sans-serif';
            ctx.fillText('使用中', ur.x + ur.w - 16, ur.y + ur.h * 0.32);
          }
        }

        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(190,175,215,0.78)';
        ctx.font = '15px sans-serif';
        ctx.fillText('每艘舰定死一套大招，8 套各不相同；第 9 张卡固定给下面三张强化：', 40, ct + ch * 0.685);

        var gapXU2 = 16, wU2 = (W - 80 - gapXU2 * 2) / 3, hU2 = ch * 0.135;
        for (var uu = 0; uu < ULT_UPGRADES.length; uu++) {
          var up = ULT_UPGRADES[uu];
          var upr = { x: 40 + uu * (wU2 + gapXU2), y: ct + ch * 0.725, w: wU2, h: hU2 };
          var rar2 = RAR[up.rar] || RAR.epic;
          ctx.fillStyle = 'rgba(46,36,66,0.34)';
          roundRect(upr.x, upr.y, upr.w, upr.h, 10, ctx.fillStyle);
          ctx.strokeStyle = rar2.line;
          ctx.lineWidth = 2;
          ctx.strokeRect(upr.x, upr.y, upr.w, upr.h);
          ctx.textAlign = 'left';
          ctx.fillStyle = rar2.hi;
          ctx.font = 'bold 19px sans-serif';
          ctx.fillText(up.name, upr.x + 16, upr.y + upr.h * 0.30);
          ctx.fillStyle = 'rgba(200,190,220,0.85)';
          ctx.font = '15px sans-serif';
          ctx.fillText(up.desc, upr.x + 16, upr.y + upr.h * 0.70);
        }
      } else {
        // ---- 6 条融合配方 ----
        var gapF = ch * 0.012, hF = ch * 0.104;
        for (var fi2 = 0; fi2 < FUSIONS.length; fi2++) {
          var fu2 = FUSIONS[fi2];
          var fr2 = { x: 40, y: ct + ch * 0.186 + fi2 * (hF + gapF), w: W - 80, h: hF };
          ctx.fillStyle = 'rgba(52,40,26,0.36)';
          roundRect(fr2.x, fr2.y, fr2.w, fr2.h, 10, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(255,206,112,0.72)';
          ctx.lineWidth = 2;
          ctx.strokeRect(fr2.x, fr2.y, fr2.w, fr2.h);

          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.fillStyle = 'rgba(255,225,150,0.98)';
          ctx.font = 'bold 21px sans-serif';
          ctx.fillText(fu2.name, fr2.x + 18, fr2.y + fr2.h * 0.30);

          var nA = fu2.need[0], nB = fu2.need[1];
          for (var uj = 0; uj < UPGRADES.length; uj++) {
            if (UPGRADES[uj].id === nA) nA = UPGRADES[uj].name;
            if (UPGRADES[uj].id === nB) nB = UPGRADES[uj].name;
          }
          ctx.fillStyle = 'rgba(255,190,120,0.92)';
          ctx.font = 'bold 17px sans-serif';
          ctx.fillText(nA + ' 3 + ' + nB + ' 3', fr2.x + 18, fr2.y + fr2.h * 0.72);

          ctx.fillStyle = 'rgba(205,220,222,0.86)';
          ctx.font = '17px sans-serif';
          ctx.fillText(fu2.desc, fr2.x + 220, fr2.y + fr2.h * 0.72);

          if (hasFuse(fu2.id)) {
            ctx.textAlign = 'right';
            ctx.fillStyle = 'rgba(190,255,235,0.95)';
            ctx.font = 'bold 17px sans-serif';
            ctx.fillText(fuseLv[fu2.id] > 1 ? ('已升华 ×' + fuseLv[fu2.id]) : '本局已获得', fr2.x + fr2.w - 16, fr2.y + fr2.h * 0.30);
            ctx.textAlign = 'left';
          }
        }

        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(150,200,200,0.62)';
        ctx.font = '16px sans-serif';
        ctx.fillText('两条流派各自练到 3 级，下一次升级三选一里必给融合卡；满级流派可继续「超载」无限研习', W / 2, ct + ch * 0.965);
      }

      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 飞船（ship） ================= */
    function pageShip() {
      ctx.textBaseline = 'middle';
      zsRibbon('机 库', homeCT() + homeCH() * 0.042, { fs: 20 });
      // ---- 顶部：典藏舰（碎片兑换，不可用核心买）----
      var sList = superShips();
      for (var sk2 = 0; sk2 < sList.length; sk2++) {
        var sidx = sList[sk2], sb2 = SHIPS[sidx], sr = superCardRect(sk2);
        var sOwned = shipOwned(sidx);
        var sTrial = trialOnShip(sidx);
        var sOn = meta.ship === sidx;
        var col2 = sb2.tag === '超典藏' ? '255,150,90' : '190,150,255';
        var sk2f = Math.min(1, sr.h / 78);
        uiPanel(sr, 12, {
          tint: col2,
          top: sOn ? 0.40 : (sOwned ? 0.26 : 0.14),
          bot: sOn ? 0.18 : 0.06,
          stroke: sOn ? 'rgba(' + col2 + ',0.95)' : (sOwned ? 'rgba(' + col2 + ',0.55)' : 'rgba(120,130,160,0.30)'),
          lw: sOn ? 3 : 2
        });
        if (sOn) uiCorners(sr, 'rgba(' + col2 + ',0.60)', sr.h * 0.22, 2);
        // 立绘缩略：这一排原来只有名字，看图选船才有「换船」的欲望
        ctx.fillStyle = 'rgba(' + col2 + ',' + (sOwned ? 0.16 : 0.07) + ')';
        ctx.beginPath();
        ctx.arc(sr.x + sr.w * 0.26, sr.y + sr.h * 0.44, sr.w * 0.20, 0, TAU);
        ctx.fill();
        ctx.save();
        ctx.globalAlpha = sOwned ? 1 : 0.80;
        uiShipThumb(sidx, sr.x + sr.w * 0.25, sr.y + sr.h * 0.47, sr.h * 0.60, sr.w * 0.36);
        ctx.restore();

        ctx.textAlign = 'left';
        ctx.fillStyle = sOwned ? 'rgba(' + col2 + ',1)' : 'rgba(178,190,214,0.92)';
        ctx.font = 'bold ' + Math.round(11 + 13 * sk2f) + 'px sans-serif';
        var sLv0 = shipLvOf(sidx);
        ctx.fillText(sb2.name + (sLv0 ? '  Lv ' + sLv0 : ''), sr.x + sr.w * 0.46, sr.y + sr.h * 0.24);
        ctx.font = Math.round(10 + 6 * sk2f) + 'px sans-serif';
        ctx.fillStyle = sOwned ? 'rgba(' + col2 + ',0.65)' : 'rgba(160,172,196,0.62)';
        ctx.fillText(sTrial ? '体验中' : sb2.tag, sr.x + sr.w * 0.46, sr.y + sr.h * 0.44);
        // 体验过期但练过：船坞里的等级还在，得让玩家看见「不是白练」
        if (!sOwned && sLv0 > 0) {
          ctx.font = Math.round(9 + 6 * sk2f) + 'px sans-serif';
          ctx.fillStyle = 'rgba(255,205,140,0.85)';
          ctx.fillText('体验到期 · 等级保留', sr.x + sr.w * 0.46, sr.y + sr.h * 0.62);
        }

        // 底部一条碎片进度：攒到几分了直接看得出
        var spR = { x: sr.x + 12, y: sr.y + sr.h - 16 * sk2f - 6, w: sr.w - 24, h: Math.max(5, 8 * sk2f) };
        var fNeed = sb2.frag || 1, fCur = Math.min(meta.frag || 0, fNeed);
        uiBar(spR, fCur / fNeed, {
          c1: sOwned ? 'rgba(' + col2 + ',0.80)' : 'rgba(110,150,180,0.55)',
          c2: sOwned ? 'rgba(255,240,220,0.95)' : 'rgba(170,200,220,0.75)'
        });
        ctx.font = 'bold ' + Math.round(10 + 8 * sk2f) + 'px sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = sOwned ? 'rgba(255,240,225,0.96)' : 'rgba(180,196,214,0.80)';
        ctx.fillText(sTrial ? ('体验 ' + fmtTime(trialRemain()))
          : (sOwned ? (sOn ? '使用中' : '点击装备') : (fCur + ' / ' + fNeed)),
          sr.x + 12, sr.y + sr.h - 30 * sk2f);
      }

      for (var i = 0; i < SHIPS.length; i++) {
        if (SHIPS[i].frag) continue;          // 典藏舰在上面那一排
        var sh3 = SHIPS[i];
        var r3 = shipCardRect(i);
        var owned = meta.ships.indexOf(i) >= 0;
        var equipped = meta.ship === i;
        uiPanel(r3, 12, {
          tint: equipped ? '120,110,200' : '44,72,104',
          top: equipped ? 0.38 : 0.24, bot: 0.08,
          stroke: equipped ? 'rgba(185,170,255,0.90)' : 'rgba(120,160,200,0.22)',
          lw: equipped ? 3 : 2
        });
        if (equipped) {
          ctx.fillStyle = 'rgba(180,165,255,0.95)';
          roundRect(r3.x + 6, r3.y + r3.h * 0.24, 4, r3.h * 0.52, 2, ctx.fillStyle);
        }

        // 左：机身立绘（没加载好会自动退回三角）
        ctx.save();
        ctx.globalAlpha = owned ? (equipped ? 1 : 0.78) : 0.30;
        uiShipThumb(i, r3.x + 52, r3.y + r3.h * 0.5, r3.h * 0.66, 84);
        ctx.restore();

        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        var shLv = shipLvOf(i);
        var rk3 = Math.min(1, r3.h / 44);
        ctx.fillStyle = equipped ? 'rgba(238,232,255,0.98)' : (owned ? 'rgba(205,224,242,0.94)' : 'rgba(150,168,190,0.78)');
        ctx.font = 'bold ' + Math.round(15 + 9 * rk3) + 'px sans-serif';
        ctx.fillText(sh3.name + (owned ? '  Lv ' + shLv : ''), r3.x + 104, r3.y + r3.h * 0.50);

        // 右：状态（做成小胶囊）
        var capW = 132, capH = r3.h * 0.44;
        var capR = { x: r3.x + r3.w - capW - 14, y: r3.y + r3.h * 0.24, w: capW, h: capH };
        capR.w = 150; capR.x = r3.x + r3.w - capR.w - 14; capR.h = r3.h * 0.52;
        capR.y = r3.y + (r3.h - capR.h) / 2;
        ctx.textAlign = 'center';
        var capFs = Math.round(12 + 6 * rk3);
        if (equipped) {
          zsBtn(capR, '使 用 中', { tone: 'green', fs: capFs });
        } else if (owned) {
          zsBtn(capR, '点 击 装 备', { tone: 'blue', fs: capFs });
        } else {
          // 两道门：进度 + 钱。进度没到就先挂「需通关 N 关」，
          // 否则玩家攒够核心却买不了，会以为按钮坏了
          var req3 = sh3.req || 0;
          var lockTxt, lockOn;
          if (meta.bestStage < req3) { lockTxt = '需通关 ' + req3 + ' 关'; lockOn = false; }
          else { lockTxt = '解锁 ◈ ' + sh3.cost; lockOn = meta.cores >= sh3.cost; }
          zsBtn(capR, lockTxt, { tone: lockOn ? 'gold' : 'blue', fs: capFs });
        }
        // 已有的船：等级已写在船名后面，这里不再重复一行小字（会和右侧胶囊叠字）
      }
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      zsRibbon('装 备 等 级', homeCT() + homeCH() * 0.745, { fs: 16 });
      for (var qi2 = 0; qi2 < EQ_SLOTS.length; qi2++) {
        var qr = shipEqRect(qi2);
        var qe = meta.eq[qi2];
        var qhas = qe && qe.r >= 0 && qe.v > 0;
        var qlv = eqLvOf(qi2), qcost = eqUpCost(qi2);
        var qmax = qlv >= EQ_MAX_LV;
        var qcan = qhas && !qmax && meta.cores >= qcost;
        ctx.fillStyle = qhas ? (EQ_RAR[qe.r].col + '0.18)') : 'rgba(30,46,56,0.30)';
        roundRect(qr.x, qr.y, qr.w, qr.h, 9, ctx.fillStyle);
        ctx.strokeStyle = qhas ? (qcan ? 'rgba(130,255,225,0.70)' : (qmax ? 'rgba(150,215,190,0.35)' : 'rgba(130,170,170,0.40)'))
          : 'rgba(90,120,130,0.30)';
        ctx.lineWidth = 2;
        ctx.strokeRect(qr.x, qr.y, qr.w, qr.h);
        ctx.textAlign = 'left';
        var qk2 = Math.min(1, qr.h / 42);
        ctx.fillStyle = qhas ? (EQ_RAR[qe.r].light + '0.98)') : 'rgba(130,160,180,0.6)';
        ctx.font = 'bold ' + Math.round(13 + 7 * qk2) + 'px sans-serif';
        ctx.fillText(EQ_SLOTS[qi2].name, qr.x + 12, qr.y + qr.h * 0.31);
        ctx.font = Math.round(10 + 6 * qk2) + 'px sans-serif';
        ctx.fillStyle = qhas ? 'rgba(205,235,235,0.72)' : 'rgba(120,150,170,0.45)';
        ctx.fillText(qhas ? ('Lv ' + qlv + ' / ' + EQ_MAX_LV) : '空槽', qr.x + 12, qr.y + qr.h * 0.75);
        ctx.textAlign = 'right';
        ctx.font = 'bold ' + Math.round(12 + 5 * qk2) + 'px sans-serif';
        if (!qhas) { ctx.fillStyle = 'rgba(120,150,170,0.45)'; ctx.fillText('—', qr.x + qr.w - 14, qr.y + qr.h * 0.54); }
        else if (qmax) { ctx.fillStyle = 'rgba(170,225,205,0.85)'; ctx.fillText('满级', qr.x + qr.w - 14, qr.y + qr.h * 0.54); }
        else { ctx.fillStyle = qcan ? 'rgba(255,228,175,0.95)' : 'rgba(150,140,120,0.55)'; ctx.fillText('↑ ◈' + qcost, qr.x + qr.w - 14, qr.y + qr.h * 0.54); }
      }
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(140,190,190,0.6)';
      ctx.font = '20px sans-serif';
      // 当前机体的独有机制：换船不只是换数值，换的是「这套火力怎么用」
      var curSh = SHIPS[meta.ship] || SHIPS[0];
      if (curSh.traitName) {
        ctx.fillStyle = 'rgba(190,235,235,0.92)';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText('机体特性 · ' + curSh.traitName, W / 2, homeCT() + homeCH() * 0.895);
        ctx.fillStyle = 'rgba(150,205,200,0.78)';
        ctx.font = '18px sans-serif';
        ctx.fillText(curSh.traitDesc || '', W / 2, homeCT() + homeCH() * 0.927);
      }
      ctx.fillStyle = 'rgba(140,190,190,0.6)';
      ctx.font = '20px sans-serif';
      ctx.fillStyle = 'rgba(200,240,215,0.70)';
      ctx.font = '18px sans-serif';
      ctx.fillText('当前机体 Lv' + shipLvOf(meta.ship) + ' / ' + SHIP_MAX_LV + ' · 强化只加数值，不换弹道',
        W / 2, homeCT() + homeCH() * 0.972);
      // 强化 / 满级的飘字
      if (eqToast.t > 0) {
        ctx.globalAlpha = Math.min(1, eqToast.t * 2);
        ctx.fillStyle = eqToast.col;
        ctx.font = 'bold 26px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(eqToast.txt, W / 2, homeCT() + homeCH() * 0.62);
        ctx.globalAlpha = 1;
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 商店（shop）：星海招募 =================
     * 这一页只干一件事：把「抽奖 → 碎片 → 典藏舰」这条长期线讲清楚。
     * 票从哪来、保底还剩几抽、碎片够换哪艘，全部一眼可见。
     * ---------------------------------------------------------- */
    // 商店（横屏）：标题/币面板/两按钮/说明/兑换三行/页脚，全部按内容区高度排
    function pull1Rect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.305, w: (W - 80) * 0.485, h: ch * 0.105 };
    }
    function pull10Rect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40 + (W - 80) * 0.515, y: ct + ch * 0.305, w: (W - 80) * 0.485, h: ch * 0.105 };
    }
    function superRowRect(k) {
      var ct = homeCT(), ch = homeCH();
      var h = ch * 0.090, gap = ch * 0.009;
      return { x: 40, y: ct + ch * 0.550 + k * (h + gap), w: W - 80, h: h };
    }
    // 页脚说明卡：本身也是「福利中心」的入口（点一下跳过去）
    function shopFootRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.850, w: W - 80, h: ch * 0.140 };
    }
    function pageShop() {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      var ctS = homeCT(), chS2 = homeCH(), skS = Math.max(0.74, Math.min(1, chS2 / 502));
      zsRibbon('星 海 招 募', ctS + chS2 * 0.052, { fs: Math.round(24 * skS) });
      ctx.fillStyle = 'rgba(150,190,205,0.75)';
      ctx.font = Math.round(18 * skS) + 'px sans-serif';
      ctx.fillText('抽奖攒通用碎片 · 兑换典藏舰（碎片三艘通用）', W / 2, ctS + chS2 * 0.118);

      // 券 / 碎片 一块面板
      var pR = { x: 40, y: ctS + chS2 * 0.155, w: W - 80, h: chS2 * 0.125 };
      zsCard(pR, 12, { c1: 'rgba(100,118,205,0.42)', c2: 'rgba(10,24,34,0.74)', stroke: 'rgba(165,200,255,0.55)' });
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(215,235,255,0.96)';
      ctx.font = 'bold ' + Math.round(22 * skS) + 'px sans-serif';
      ctx.fillText('招募券', pR.x + 22, pR.y + pR.h * 0.30);
      ctx.fillStyle = 'rgba(150,245,225,1)';
      ctx.font = 'bold ' + Math.round(30 * skS) + 'px sans-serif';
      ctx.fillText(String(meta.gachaTick || 0), pR.x + 118, pR.y + pR.h * 0.30);
      ctx.fillStyle = 'rgba(215,235,255,0.96)';
      ctx.font = 'bold ' + Math.round(22 * skS) + 'px sans-serif';
      ctx.fillText('碎片', pR.x + W * 0.42, pR.y + pR.h * 0.30);
      ctx.fillStyle = 'rgba(255,226,160,1)';
      ctx.font = 'bold ' + Math.round(30 * skS) + 'px sans-serif';
      ctx.fillText(String(meta.frag || 0), pR.x + W * 0.42 + 74, pR.y + pR.h * 0.30);
      ctx.fillStyle = 'rgba(160,200,215,0.80)';
      ctx.font = Math.round(17 * skS) + 'px sans-serif';
      // 保底只说机制、不报进度：进度条摆出来，玩家会算「还差几抽才划算」
      ctx.fillText('每次招募都给奖励：典藏碎片 或 核心', pR.x + 22, pR.y + pR.h * 0.72);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(150,180,215,0.62)';
      ctx.font = Math.round(16 * skS) + 'px sans-serif';
      ctx.fillText('典藏池 ' + superShips().length + ' 艘 · 碎片三艘通用',
        pR.x + pR.w - 22, pR.y + pR.h * 0.72);

      // 两个按钮：十连是金框，单抽是青框，能抽的时候外圈带一圈呼吸光
      var p1 = pull1Rect(), p10 = pull10Rect();
      var c1 = (meta.gachaTick || 0) >= 1, c10 = (meta.gachaTick || 0) >= 10;
      zsBtn(p1, '招 募 1 次', { tone: c1 ? 'blue' : 'gray', fs: Math.round(24 * skS), sub: '券 1 张' });
      zsBtn(p10, '招 募 10 次', { tone: c10 ? 'gold' : 'gray', fs: Math.round(24 * skS), sub: '券 10 张 · 一次抽完' });
      if (c10) {
        var pulse = 0.5 + 0.5 * Math.sin(time * 3.2);
        ctx.strokeStyle = 'rgba(255,215,140,' + (0.20 + 0.28 * pulse) + ')';
        ctx.lineWidth = 6;
        ctx.strokeRect(p10.x - 4, p10.y - 4, p10.w + 8, p10.h + 8);
      }

      // 攒票口径：按钮下方一行小字，别挤进面板里
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(150,180,215,0.62)';
      ctx.font = Math.round(16 * skS) + 'px sans-serif';
      ctx.fillText('券从哪来：通关一关 +' + PULL_TICK_PER_STAGE + ' · 每日登录 +' + PULL_TICK_DAILY +
        ' · 福利中心每日再 +' + DAILY_TICK + '　现有 ' + (meta.gachaTick || 0) + ' 张', W / 2, ctS + chS2 * 0.438);

      // 上一次招募的汇总留在这里：面板关掉之后也还能回看抽到了什么
      if (lastPull) {
        ctx.fillStyle = 'rgba(255,226,160,0.88)';
        ctx.font = 'bold ' + Math.round(17 * skS) + 'px sans-serif';
        ctx.fillText('上次招募 ' + lastPull.n + ' 抽：碎片 +' + lastPull.frag + ' · 核心 +' + lastPull.cores
          + (lastPull.cards ? (' · 体验卡 ×' + lastPull.cards) : ''), W / 2, ctS + chS2 * 0.474);
      }

      // 典藏舰兑换
      zsRibbon('典 藏 舰 兑 换', ctS + chS2 * 0.512, { fs: Math.round(17 * skS) });

      var sList = superShips();
      for (var k = 0; k < sList.length; k++) {
        var sidx = sList[k], sb = SHIPS[sidx], r5 = superRowRect(k);
        var owned2 = meta.ships.indexOf(sidx) >= 0;
        var col3 = sb.tag === '超典藏' ? '255,150,90' : '190,150,255';
        var canEx = (meta.frag || 0) >= sb.frag;
        zsCard(r5, 12, {
          c1: owned2 ? 'rgba(' + col3 + ',0.34)' : (canEx ? 'rgba(255,205,120,0.34)' : 'rgba(58,72,96,0.40)'),
          c2: 'rgba(10,22,30,0.74)',
          stroke: owned2 ? 'rgba(' + col3 + ',0.80)' : (canEx ? 'rgba(255,220,150,0.85)' : 'rgba(130,150,180,0.32)')
        });

        // 立绘缩略：三艘都用现成立绘借位，谁是「大船」看一眼就有数
        ctx.save();
        ctx.globalAlpha = owned2 ? 0.95 : 0.55;
        uiShipThumb(sidx, r5.x + 40, r5.y + r5.h * 0.55, r5.h * 0.56, 66);
        ctx.restore();

        ctx.textAlign = 'left';
        var nmW;
        var rsK = Math.min(1, r5.h / 46);
        ctx.fillStyle = owned2 || canEx ? 'rgba(' + col3 + ',1)' : 'rgba(170,182,205,0.85)';
        ctx.font = 'bold ' + Math.round(15 + 9 * rsK) + 'px sans-serif';
        ctx.fillText(sb.name, r5.x + 84, r5.y + r5.h * 0.50);
        nmW = ctx.measureText ? ctx.measureText(sb.name).width : sb.name.length * 22;
        // 标签做成小徽记，位置跟着名字实际宽度走，别用手算的固定位移
        ctx.font = 'bold ' + Math.round(11 + 5 * rsK) + 'px sans-serif';
        var tagH = r5.h * 0.56;
        var tw3 = (ctx.measureText ? ctx.measureText(sb.tag).width : sb.tag.length * 16) + 22;
        var tagX = r5.x + 84 + nmW + 12;
        ctx.fillStyle = 'rgba(' + col3 + ',0.20)';
        roundRect(tagX, r5.y + r5.h * 0.50 - tagH / 2, tw3, tagH, tagH / 2, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(' + col3 + ',0.65)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(tagX, r5.y + r5.h * 0.50 - tagH / 2, tw3, tagH);
        ctx.fillStyle = 'rgba(' + col3 + ',0.95)';
        ctx.textAlign = 'center';
        ctx.fillText(sb.tag, tagX + tw3 / 2, r5.y + r5.h * 0.50);

        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(170,195,215,0.78)';
        ctx.font = '18px sans-serif';

        var exR = { x: r5.x + r5.w - 176, y: r5.y + (r5.h - r5.h * 0.62) / 2, w: 160, h: r5.h * 0.62 };
        var exFs = Math.round(14 + 7 * rsK);
        if (owned2) zsBtn(exR, '已 拥 有', { tone: 'gray', fs: exFs });
        else zsBtn(exR, '兑 换 ◈' + sb.frag, { tone: canEx ? 'gold' : 'blue', fs: exFs, sub: '碎片 ' + (meta.frag || 0) });
      }

      // 页脚：原来两行裸字飘在空白里，收进一块说明卡
      var fR = shopFootRect();
      zsCard(fR, 12, { c1: 'rgba(50,110,120,0.34)', c2: 'rgba(8,24,30,0.72)', stroke: 'rgba(120,185,190,0.32)' });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(180,225,220,0.88)';
      var fkS = Math.min(1, fR.h / 64);
      ctx.font = 'bold ' + Math.round(12 + 9 * fkS) + 'px sans-serif';
      ctx.fillText('券从哪来', W / 2, fR.y + fR.h * 0.19);
      var srcs = [
        ['通关主线', '每关 +' + PULL_TICK_PER_STAGE, '150,235,215'],
        ['每日福利', '核心 + 券', '255,215,150'],
        ['典藏体验', '每 ' + TRIAL_EVERY + ' 抽 · 2 小时', '190,170,255']
      ];
      var cw3 = (fR.w - W * 0.06) / 3;
      for (var si3 = 0; si3 < 3; si3++) {
        var cx3 = fR.x + W * 0.03 + si3 * cw3;
        ctx.fillStyle = 'rgba(' + srcs[si3][2] + ',0.16)';
        roundRect(cx3 + 4, fR.y + fR.h * 0.36, cw3 - 8, fR.h * 0.44, 8, ctx.fillStyle);
        ctx.fillStyle = 'rgba(' + srcs[si3][2] + ',0.92)';
        ctx.font = 'bold ' + Math.round(11 + 8 * fkS) + 'px sans-serif';
        ctx.fillText(srcs[si3][0], cx3 + cw3 / 2, fR.y + fR.h * 0.49);
        ctx.fillStyle = 'rgba(210,235,235,0.82)';
        ctx.font = Math.round(10 + 8 * fkS) + 'px sans-serif';
        ctx.fillText(srcs[si3][1], cx3 + cw3 / 2, fR.y + fR.h * 0.69);
      }
      ctx.fillStyle = 'rgba(140,190,190,0.55)';
      ctx.font = Math.round(10 + 8 * fkS) + 'px sans-serif';
      ctx.fillText('个人主体 · 纯广告变现 · 不设任何内购与充值　▸ 点这里进福利中心', W / 2, fR.y + fR.h * 0.94);
      // 招募结果的飘字：这一页自己画，别指望别的页面的 toast 层
      if (eqToast.t > 0) {
        ctx.globalAlpha = Math.min(1, eqToast.t * 1.6);
        ctx.fillStyle = eqToast.col;
        ctx.font = 'bold 25px sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(eqToast.txt, W / 2, H * 0.860);
        ctx.globalAlpha = 1;
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }
    /* ================= 福利中心（每日 / 新手七天 / 典藏体验卡） ================= */
    // 福利中心（横屏）：每日补给 / 新手七天七格 / 典藏体验卡，三段按内容区高度排
    function giftDailyRect() { var ct = homeCT(), ch = homeCH(); return { x: 40, y: ct + ch * 0.135, w: W - 80, h: ch * 0.170 }; }
    function giftDailyBtnRect() {
      var r = giftDailyRect();
      var bw3 = Math.min(230, r.w * 0.22), bh3 = Math.min(56, r.h * 0.56);
      return { x: r.x + r.w - bw3 - 22, y: r.y + (r.h - bh3) / 2, w: bw3, h: bh3 };
    }
    function giftDayRect(i) {
      var ct = homeCT(), ch = homeCH();
      var gap = 11, w = (W - 80 - gap * 6) / 7, h = ch * 0.250;
      return { x: 40 + i * (w + gap), y: ct + ch * 0.410, w: w, h: h };
    }
    function giftTrialRect() { var ct = homeCT(), ch = homeCH(); return { x: 40, y: ct + ch * 0.715, w: W - 80, h: ch * 0.280 }; }
    // 体验卡卡面：一张卡里并排放两艘普通典藏，点哪半边就是选哪艘
    function giftTrialCardRect() {
      var r = giftTrialRect();
      return { x: r.x + 22, y: r.y + r.h * 0.38, w: r.w - 44, h: r.h * 0.575 };
    }
    function giftTrialHalfRect(k) {
      var c = giftTrialCardRect(), gap = 18, w = (c.w - gap) / 2;
      return { x: c.x + k * (w + gap), y: c.y, w: w, h: c.h };
    }

    function pageGift() {
      var ct = homeCT(), ch = homeCH();
      zsRibbon('福 利 中 心', ct + ch * 0.045, { fs: 22 });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      var readyN = (dailyReady() ? 1 : 0) + newbieLeft();
      ctx.font = '16px sans-serif';
      ctx.fillStyle = readyN > 0 ? 'rgba(255,214,140,0.95)' : 'rgba(150,205,200,0.78)';
      ctx.fillText(readyN > 0 ? ('有 ' + readyN + ' 份奖励可以领') : '今天的都领完了，明天再来', W / 2, ct + ch * 0.098);

      /* ---- ① 每日奖励 ---- */
      var dr = giftDailyRect();
      var dk = Math.max(0.72, Math.min(1, dr.h / 86));
      var dReady = dailyReady();
      zsCard(dr, 12, {
        c1: dReady ? 'rgba(255,205,120,0.34)' : 'rgba(40,86,92,0.46)',
        c2: 'rgba(8,24,30,0.74)',
        stroke: dReady ? 'rgba(255,222,150,0.88)' : 'rgba(120,180,180,0.30)'
      });
      var dch = dr.h * 0.46;
      zsChip({ x: dr.x + 20, y: dr.y + (dr.h - dch) / 2, w: dch, h: dch }, '◈', '255,206,120', { gs: 0.44 });
      var dx0 = dr.x + 20 + dch + 16;
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(255,238,205,0.98)';
      ctx.font = 'bold ' + Math.round(22 * dk) + 'px sans-serif';
      ctx.fillText('每 日 补 给', dx0, dr.y + dr.h * 0.25);
      ctx.fillStyle = 'rgba(225,240,240,0.88)';
      ctx.font = 'bold ' + Math.round(21 * dk) + 'px sans-serif';
      ctx.fillText('◈ ' + DAILY_CORE + '　招募券 ×' + DAILY_TICK, dx0, dr.y + dr.h * 0.55);
      ctx.fillStyle = 'rgba(160,205,205,0.66)';
      ctx.font = Math.round(16 * dk) + 'px sans-serif';
      ctx.fillText(dReady ? '一天一次，跨零点刷新' : '今天已领，明天零点再来', dx0, dr.y + dr.h * 0.83);
      var dbr = giftDailyBtnRect();
      zsBtn(dbr, dReady ? '领 取' : '已 领 取', { tone: dReady ? 'gold' : 'gray', fs: Math.round(14 + 8 * dk) });

      /* ---- ② 新手七天 ---- */
      var dayN = newbieDayNo();
      zsRibbon('新 手 七 天', ct + ch * 0.330, { fs: 17 });
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(150,205,200,0.75)';
      ctx.font = '15px sans-serif';
      ctx.fillText('第 ' + dayN + ' 天 / 共 7 天 · 一天开一格，D1/D3/D5 各带一张体验卡', W / 2, ct + ch * 0.383);

      for (var di = 0; di < NEWBIE.length; di++) {
        var rw = NEWBIE[di], dIdx = di + 1, r7 = giftDayRect(di);
        var got = !!(meta.ndClaimed && meta.ndClaimed[dIdx]);
        var can = newbieReady(dIdx);
        var unlocked = dIdx <= dayN;
        zsCard(r7, 9, {
          c1: got ? 'rgba(50,96,96,0.40)' : (can ? 'rgba(255,200,110,0.34)' : 'rgba(44,56,76,0.36)'),
          c2: 'rgba(6,20,26,0.72)',
          stroke: got ? 'rgba(120,190,180,0.35)' : (can ? 'rgba(255,220,150,0.90)' : 'rgba(110,130,160,0.26)')
        });
        var k7 = Math.max(0.72, Math.min(1, r7.h / 130));
        ctx.textAlign = 'center';
        ctx.fillStyle = got ? 'rgba(150,200,195,0.55)' : (can ? 'rgba(255,232,180,1)' : 'rgba(150,170,195,0.70)');
        ctx.font = 'bold ' + Math.round(22 * k7) + 'px sans-serif';
        ctx.fillText('D' + dIdx, r7.x + r7.w / 2, r7.y + r7.h * 0.14);
        ctx.font = Math.round(16 * k7) + 'px sans-serif';
        ctx.fillStyle = got ? 'rgba(140,180,180,0.50)' : 'rgba(185,215,215,0.80)';
        ctx.fillText(rw.tag, r7.x + r7.w / 2, r7.y + r7.h * 0.30);
        // 奖励：核心 / 券 / 碎片，最多两行
        ctx.font = 'bold ' + Math.round(18 * k7) + 'px sans-serif';
        ctx.fillStyle = got ? 'rgba(140,175,175,0.50)' : 'rgba(255,226,160,0.95)';
        ctx.fillText('◈' + rw.core, r7.x + r7.w / 2, r7.y + r7.h * 0.48);
        var extra = [];
        if (rw.tick) extra.push('券' + rw.tick);
        if (rw.frag) extra.push('碎片' + rw.frag);
        if (rw.card) extra.push('体验卡');
        ctx.font = Math.round(16 * k7) + 'px sans-serif';
        ctx.fillStyle = got ? 'rgba(140,175,175,0.45)' : 'rgba(170,225,225,0.85)';
        if (extra.length <= 2) {
          ctx.fillText(extra.join(' · ') || '—', r7.x + r7.w / 2, r7.y + r7.h * 0.63);
        } else {
          ctx.fillText(extra.slice(0, 2).join(' · '), r7.x + r7.w / 2, r7.y + r7.h * 0.60);
          ctx.fillText(extra.slice(2).join(' · '), r7.x + r7.w / 2, r7.y + r7.h * 0.72);
        }
        // 底部状态：已领 / 可领 / 第 N 天开
        ctx.font = 'bold ' + Math.round(16 * k7) + 'px sans-serif';
        if (got) {
          ctx.fillStyle = 'rgba(150,195,190,0.55)';
          ctx.fillText('已 领', r7.x + r7.w / 2, r7.y + r7.h * 0.89);
        } else if (can) {
          ctx.fillStyle = 'rgba(255,235,190,' + (0.85 + 0.15 * Math.sin(time * 4 + di)) + ')';
          ctx.fillText('点 击 领', r7.x + r7.w / 2, r7.y + r7.h * 0.89);
        } else {
          ctx.fillStyle = 'rgba(140,160,185,0.60)';
          ctx.fillText(unlocked ? '—' : ('第 ' + dIdx + ' 天开'), r7.x + r7.w / 2, r7.y + r7.h * 0.89);
        }
      }

      /* ---- ③ 典藏体验卡 ---- */
      zsRibbon('典 藏 体 验 卡', ct + ch * 0.688, { fs: 17 });
      var tr3 = giftTrialRect();
      var cards = meta.trialCard || 0;
      var act = meta.trialShip >= 0 && trialRemain() > 0;
      zsCard(tr3, 12, {
        c1: act ? 'rgba(255,180,110,0.30)' : (cards > 0 ? 'rgba(190,160,255,0.28)' : 'rgba(60,72,96,0.40)'),
        c2: 'rgba(8,22,30,0.76)',
        stroke: act ? 'rgba(255,200,140,0.85)' : (cards > 0 ? 'rgba(205,180,255,0.72)' : 'rgba(130,150,180,0.30)')
      });
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(225,235,255,0.96)';
      ctx.font = 'bold 19px sans-serif';
      ctx.fillText('累计招募 ' + (meta.pullTotal || 0) + ' 次', tr3.x + 22, tr3.y + tr3.h * 0.15);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(255,220,160,0.95)';
      ctx.font = 'bold 18px sans-serif';
      ctx.fillText(cards > 0 ? ('待领取 ×' + cards) : ('再 ' + trialNextIn() + ' 抽可领'), tr3.x + tr3.w - 22, tr3.y + tr3.h * 0.15);
      // 进度条：满 50 就发一张
      var gb = { x: tr3.x + 22, y: tr3.y + tr3.h * 0.255, w: tr3.w - 44, h: Math.max(7, tr3.h * 0.07) };
      uiBar(gb, ((meta.pullTotal || 0) % TRIAL_EVERY) / TRIAL_EVERY, {
        c1: 'rgba(200,170,255,0.80)', c2: 'rgba(255,238,210,0.95)'
      });
      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(175,200,220,0.78)';
      ctx.font = '15px sans-serif';
      ctx.fillText(act
        ? ('体验中：' + SHIPS[meta.trialShip].name + '　剩余 ' + fmtTime(trialRemain()))
        : (cards > 0 ? '想好了再领：点哪艘，领到手就开始 2 小时计时' : ('每满 ' + TRIAL_EVERY + ' 抽可领一张，不领会一直留着')),
        tr3.x + 22, tr3.y + tr3.h * 0.345);
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(160,185,205,0.60)';
      ctx.font = '14px sans-serif';
      ctx.fillText('不领取不计时 · 只给星穹 / 永潮 · 到期自动退回', tr3.x + tr3.w - 22, tr3.y + tr3.h * 0.345);

      // 一张卡、两艘船二选一：卡面摆在下面，点哪半边就用掉这张卡
      var cr = giftTrialCardRect();
      if (act) {
        zsCard(cr, 12, {
          c1: 'rgba(255,186,110,0.34)', c2: 'rgba(12,20,26,0.88)',
          stroke: 'rgba(255,214,150,0.92)'
        });
        uiShipThumb(meta.trialShip, cr.x + cr.h * 0.50, cr.y + cr.h * 0.52, cr.h * 0.80, cr.h * 1.0);
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(255,240,205,1)';
        ctx.font = 'bold 21px sans-serif';
        ctx.fillText(SHIPS[meta.trialShip].name + ' · 体验中', cr.x + cr.h * 1.0, cr.y + cr.h * 0.30);
        ctx.fillStyle = 'rgba(255,232,180,1)';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(fmtTime(trialRemain()), cr.x + cr.h * 1.0, cr.y + cr.h * 0.58);
        ctx.fillStyle = 'rgba(200,220,225,0.72)';
        ctx.font = '15px sans-serif';
        ctx.fillText('到期自动退回原舰，练过的等级留在船坞里', cr.x + cr.h * 1.0, cr.y + cr.h * 0.84);
      } else if (cards > 0) {
        zsCard(cr, 12, {
          c1: 'rgba(200,170,255,0.30)', c2: 'rgba(12,20,30,0.88)',
          stroke: 'rgba(225,205,255,0.92)'
        });
        for (var tk = 0; tk < 2; tk++) {
          var tIdx = 5 + tk, tShip = SHIPS[tIdx], hf = giftTrialHalfRect(tk);
          var ownedP = meta.ships.indexOf(tIdx) >= 0;
          var hl = tIdx === 5 ? '190,150,255' : '150,215,255';
          var kh = Math.max(0.78, Math.min(1, hf.h / 78));
          ctx.fillStyle = ownedP ? 'rgba(70,80,96,0.26)' : 'rgba(' + hl + ',0.14)';
          roundRect(hf.x + 4, hf.y + 4, hf.w - 8, hf.h - 8, 10, ctx.fillStyle);
          ctx.save();
          ctx.globalAlpha = ownedP ? 0.35 : 1;
          uiShipThumb(tIdx, hf.x + hf.h * 0.42, hf.y + hf.h * 0.50, hf.h * 0.74, hf.h * 0.95);
          ctx.restore();
          ctx.textAlign = 'left';
          ctx.fillStyle = ownedP ? 'rgba(160,175,190,0.70)' : 'rgba(' + hl + ',1)';
          ctx.font = 'bold ' + Math.round(21 * kh) + 'px sans-serif';
          ctx.fillText(tShip.name, hf.x + hf.h * 0.82, hf.y + hf.h * 0.30);
          ctx.font = Math.round(15 * kh) + 'px sans-serif';
          ctx.fillStyle = ownedP ? 'rgba(150,165,180,0.60)' : 'rgba(235,242,255,0.86)';
          ctx.fillText(ownedP ? '已是永久舰' : ((tIdx === meta.ship ? '乘坐中' : 'Lv ' + shipLvOf(tIdx)) + ' · 点它领取'),
            hf.x + hf.h * 0.82, hf.y + hf.h * 0.56);
          if (!ownedP) {
            ctx.fillStyle = 'rgba(255,232,180,0.96)';
            ctx.font = 'bold ' + Math.round(16 * kh) + 'px sans-serif';
            ctx.fillText('领取即开始 2 小时', hf.x + hf.h * 0.82, hf.y + hf.h * 0.80);
          }
        }
        // 中间竖线：明示这是「一张卡的两个选项」
        ctx.fillStyle = 'rgba(235,215,255,0.55)';
        ctx.fillRect(cr.x + cr.w / 2 - 1, cr.y + cr.h * 0.16, 2, cr.h * 0.68);
      } else {
        zsCard(cr, 12, {
          c1: 'rgba(60,72,96,0.34)', c2: 'rgba(10,20,28,0.80)',
          stroke: 'rgba(120,140,170,0.28)'
        });
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(160,185,205,0.75)';
        ctx.font = 'bold ' + Math.round(Math.max(15, Math.min(20, cr.h * 0.30))) + 'px sans-serif';
        ctx.fillText('还没有体验卡', cr.x + cr.w / 2, cr.y + cr.h * 0.34);
        ctx.fillStyle = 'rgba(150,175,195,0.62)';
        ctx.font = Math.round(Math.max(13, Math.min(16, cr.h * 0.24))) + 'px sans-serif';
        ctx.fillText('累计招募满 ' + TRIAL_EVERY + ' 次发一张（再 ' + trialNextIn() + ' 抽）· 到手后星穹 / 永潮选一艘体验 2 小时',
          cr.x + cr.w / 2, cr.y + cr.h * 0.70);
      }
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }
    // 毫秒 → 1:59:59
    function fmtTime(ms) {
      var s = Math.max(0, Math.floor(ms / 1000));
      var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      return h + ':' + (m < 10 ? '0' : '') + m + ':' + (ss < 10 ? '0' : '') + ss;
    }

    // 招募：把这一批结果压成一条飘字（碎片 / 核心 / 保底次数都写清楚）
    function doPull(n) {
      if ((meta.gachaTick || 0) < n) {
        eqToast = { t: 1.3, txt: '招募券不够（要 ' + n + ' 张，现有 ' + (meta.gachaTick || 0) + ' 张）', col: 'rgba(255,170,140,0.95)' };
        sfx('empty', 0.9);
        return;
      }
      var res = pullMany(n);
      var frag = 0, cores = 0, pity = 0, cards = 0;
      for (var i = 0; i < res.length; i++) {
        frag += res[i].frag;
        cores += res[i].cores;
        if (res[i].pity) pity++;
        if (res[i].card) cards++;
      }
      lastPull = { frag: frag, cores: cores, cards: cards, n: res.length, pity: pity };
      // 抽完就把「每一抽」摊开给玩家看：这是抽卡，光飘一行汇总不算开奖
      openPullSheet(res);
      sfx(frag ? 'killBig' : 'hit', 0.9);
    }

    /* ---------------- 招募结果面板 ----------------
     * 单抽是一张大卡，十连是 5 列 × 2 行，逐张翻开（0.06s 一张）。
     * 三种产出颜色分开：碎片金、核心蓝、体验卡粉紫；保底那张加金色描边和「保底」角标。
     * -------------------------------------------------- */
    function openPullSheet(list) { pullSheet = { list: list, t: 0 }; }
    function closePullSheet() { pullSheet = null; }

    function drawPullSheet() {
      if (!pullSheet) return;
      var L = pullSheet.list, n = L.length;
      if (!n) { pullSheet = null; return; }
      var cols = n <= 3 ? n : 5;
      var rows = Math.ceil(n / cols);
      var px = W * 0.055, pw = W * 0.89, py = H * 0.185, ph = H * 0.605;

      // 背景压暗（不挡主页，但一眼看出这是浮层）
      ctx.fillStyle = 'rgba(1,7,11,0.76)';
      ctx.fillRect(0, 0, W, H);
      zsCard({ x: px, y: py, w: pw, h: ph }, 18, {
        c1: 'rgba(24,46,70,0.97)', c2: 'rgba(6,16,24,0.98)', stroke: 'rgba(150,210,240,0.55)'
      });

      var headH = H * 0.085, footH = H * 0.105;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(226,244,255,0.98)';
      ctx.font = 'bold 34px sans-serif';
      ctx.fillText('招 募 结 果', W / 2, py + headH * 0.55);
      ctx.fillStyle = 'rgba(150,185,215,0.78)';
      ctx.font = '19px sans-serif';
      ctx.fillText('本次消耗招募券 ×' + n + (n >= 10 ? '　·　一次抽完' : ''), W / 2, py + headH * 1.12);

      var gap = pw * 0.018;
      var areaX = px + gap, areaW = pw - gap * 2;
      var areaY = py + headH * 1.55, areaH = ph - headH * 1.55 - footH;
      var tw = (areaW - gap * (cols - 1)) / cols;
      var th = Math.min(tw * 1.26, (areaH - gap * (rows - 1)) / rows);
      if (th > tw * 1.26) th = tw * 1.26;
      // 单抽 / 三连不要一张卡吃到整个面板宽，收到 0.52 宽再居中
      if (n <= 3) { tw = Math.min(tw, pw * 0.52); th = Math.min(tw * 1.30, areaH); }
      var totalW = tw * cols + gap * (cols - 1);
      var totalH = th * rows + gap * (rows - 1);
      var ox = px + (pw - totalW) / 2;
      var oy = areaY + Math.max(0, (areaH - totalH) / 2);

      for (var i = 0; i < n; i++) {
        var a = Math.max(0, Math.min(1, (pullSheet.t - i * 0.06) / 0.16));
        if (a <= 0) continue;
        var cx2 = ox + (i % cols) * (tw + gap);
        var cy2 = oy + Math.floor(i / cols) * (th + gap);
        var it = L[i];
        var kind = it.card ? 'card' : (it.frag ? 'frag' : 'cores');
        var rgb = kind === 'frag' ? '255,226,150' : (kind === 'card' ? '255,150,215' : '150,205,255');
        var sym = kind === 'frag' ? '✦' : (kind === 'card' ? '★' : '◈');
        var nm = kind === 'frag' ? '典藏碎片' : (kind === 'card' ? '体验卡' : '核心');
        var amt = kind === 'frag' ? ('+' + it.frag) : (kind === 'card' ? '×1 可领' : ('+' + it.cores));

        ctx.save();
        ctx.globalAlpha = a;
        var sc = 0.86 + 0.14 * a;
        ctx.translate(cx2 + tw / 2, cy2 + th / 2);
        ctx.scale(sc, sc);
        ctx.translate(-tw / 2, -th / 2);
        zsCard({ x: 0, y: 0, w: tw, h: th }, 14, {
          c1: 'rgba(' + rgb + ',0.30)',
          c2: 'rgba(10,22,32,0.92)',
          stroke: 'rgba(' + rgb + ',0.9)'
        });
        if (it.pity) {
          // 保底那张：金色描边 + 角标（roundRect 只负责铺路径，这里补一圈 stroke）
          roundRect(0, 0, tw, th, 14, 'rgba(255,226,150,0.10)');
          ctx.strokeStyle = 'rgba(255,232,168,0.95)';
          ctx.lineWidth = 4;
          ctx.stroke();
        }
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(' + rgb + ',1)';
        ctx.font = 'bold ' + Math.round(th * 0.24) + 'px sans-serif';
        ctx.fillText(sym, tw / 2, th * 0.30);
        ctx.fillStyle = 'rgba(228,242,255,0.96)';
        ctx.font = 'bold ' + Math.round(th * 0.115) + 'px sans-serif';
        ctx.fillText(nm, tw / 2, th * 0.60);
        ctx.fillStyle = 'rgba(' + rgb + ',1)';
        ctx.font = 'bold ' + Math.round(th * 0.155) + 'px sans-serif';
        ctx.fillText(amt, tw / 2, th * 0.80);
        if (it.pity) {
          ctx.fillStyle = 'rgba(255,238,180,0.98)';
          ctx.font = 'bold ' + Math.round(th * 0.095) + 'px sans-serif';
          ctx.fillText('保底', tw / 2, th * 0.955);
        }
        ctx.restore();
      }

      // 底部汇总 + 关闭提示
      var fy = py + ph - footH * 0.72;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(200,230,245,0.92)';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('碎片 +' + (lastPull ? lastPull.frag : 0) +
        '　核心 +' + (lastPull ? lastPull.cores : 0) +
        (lastPull && lastPull.cards ? ('　体验卡 ×' + lastPull.cards + '（福利中心领）') : ''),
        W / 2, fy);
      ctx.fillStyle = 'rgba(140,175,205,0.75)';
      ctx.font = '18px sans-serif';
      ctx.fillText('点任意位置关掉', W / 2, fy + H * 0.035);
    }
    function doUnlockSuper(k) {
      var sList = superShips(), idx = sList[k];
      if (idx === undefined) return;
      var ret = unlockSuper(idx);
      if (ret === -1) eqToast = { t: 1.4, txt: '碎片不够（要 ' + SHIPS[idx].frag + '，现有 ' + (meta.frag || 0) + '）', col: 'rgba(255,170,140,0.95)' };
      else if (ret === -2) eqToast = { t: 1.4, txt: '这艘已经拥有了', col: 'rgba(200,235,255,0.95)' };
      else if (ret >= 0) eqToast = { t: 1.8, txt: '获得典藏舰「' + SHIPS[idx].name + '」！', col: 'rgba(255,232,170,0.98)' };
    }

    /* ================= 任务页（引导主线 / 养成 / 副本） ================= */
    var taskCat = 0;
    // 任务页（横屏）：分类页签 → 任务卡（落位区由下方「下一站 / 说明 / 进度总览」反推）
    function taskTabRect(i) {
      var ct = homeCT(), ch = homeCH();
      var w = (W - 80) / 3;
      return { x: 40 + i * w, y: ct + ch * 0.140, w: w, h: ch * 0.080 };
    }
    function taskNextRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.735, w: W - 80, h: ch * 0.078 };
    }
    function taskTipY() {
      var nr = taskNextRect();
      return nr.y + nr.h + (homeCH() * 0.032);
    }
    function taskRailRect() {
      var ct = homeCT(), ch = homeCH();
      return { x: 40, y: ct + ch * 0.890, w: W - 80, h: ch * 0.100 };
    }
    function taskRowGap() { return homeCH() * 0.012; }
    function taskRowH() {
      var n = Math.max(1, taskList().length);
      var top = homeCT() + homeCH() * 0.245;
      var bot = taskNextRect().y - homeCH() * 0.014;
      var maxH = (bot - top - (n - 1) * taskRowGap()) / n;
      return Math.max(44, Math.min(homeCH() * 0.145, maxH));
    }
    function taskRowRect(i) {
      var h = taskRowH();
      return { x: 40, y: homeCT() + homeCH() * 0.245 + i * (h + taskRowGap()), w: W - 80, h: h };
    }
    function taskBtnRect(i) {
      var r = taskRowRect(i);
      var bw2 = Math.min(190, r.w * 0.19), bh2 = Math.max(30, r.h * 0.56);
      return { x: r.x + r.w - bw2 - 14, y: r.y + (r.h - bh2) / 2, w: bw2, h: bh2 };
    }
    // 一条线里已经放出来、还没领的任务（按链条顺序）
    function taskPending() {
      var out = [];
      for (var i = 0; i < TASKS.length; i++) {
        if (TASKS[i].cat === taskCat && taskUnlocked(TASKS[i]) && !taskClaimed(TASKS[i])) out.push(TASKS[i]);
      }
      return out;
    }
    var TASK_ROWS_MAX = 4;
    // 领过的任务不再占着位置：它一消失，后面的任务整体往上顶，原位置换成了下一条。
    // 主线一关一条之后条数会很长，所以一屏只按链条顺序铺 4 行，
    // 剩下的折进底部提示——不跳着排，才不会出现「第 3 关」下面直接接「第 17 关」。
    function taskList() {
      return taskPending().slice(0, TASK_ROWS_MAX);
    }
    function taskHiddenCount() { return Math.max(0, taskPending().length - taskList().length); }
    // 这一条线后面还压着几条（没达成的那条先不铺出来，只给个「下一站」预告）
    function taskNextLocked() {
      for (var i = 0; i < TASKS.length; i++) {
        if (TASKS[i].cat === taskCat && !taskUnlocked(TASKS[i])) return TASKS[i];
      }
      return null;
    }

    function pageTask() {
      var ct = homeCT(), ch = homeCH();
      var can = taskClaimableCount();
      var padW = 40, fullW = W - 80;
      zsRibbon('任 务', ct + ch * 0.048, { fs: 22 });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = '16px sans-serif';
      ctx.fillStyle = can > 0 ? 'rgba(255,214,140,0.95)' : 'rgba(150,205,200,0.78)';
      ctx.fillText(can > 0 ? ('有 ' + can + ' 条可以领取') : '任务进度跟着账号记，领过的不会再来了', W / 2, ct + ch * 0.102);

      // 三个分类页签
      for (var ci = 0; ci < TASK_CATS.length; ci++) {
        var tr = taskTabRect(ci);
        var on = ci === taskCat;
        var tfs = Math.round(Math.max(14, Math.min(23, tr.h * 0.62)));
        if (!on) {
          ctx.fillStyle = 'rgba(26,54,62,0.46)';
          roundRect(tr.x + 4, tr.y, tr.w - 8, tr.h, tr.h / 2, ctx.fillStyle);
          ctx.strokeStyle = 'rgba(120,190,190,0.30)';
          ctx.lineWidth = 2;
          ctx.strokeRect(tr.x + 4, tr.y, tr.w - 8, tr.h);
        } else {
          zsBtn({ x: tr.x + 8, y: tr.y, w: tr.w - 16, h: tr.h }, TASK_CATS[ci], { tone: 'gold', fs: tfs });
        }
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        if (!on) {
          ctx.fillStyle = 'rgba(150,195,195,0.80)';
          ctx.font = 'bold ' + tfs + 'px sans-serif';
          ctx.fillText(TASK_CATS[ci], tr.x + tr.w / 2, tr.y + tr.h / 2);
        }
        // 该分类里有几条能领：页签右上角报数
        var sub = 0;
        for (var si = 0; si < TASKS.length; si++) {
          if (TASKS[si].cat === ci && taskDone(TASKS[si]) && !taskClaimed(TASKS[si])) sub++;
        }
        if (sub > 0) zsBadge(tr.x + tr.w - 18, tr.y + 6, sub, 12);
      }

      var list = taskList();
      var CAT_COL = ['255,206,120', '120,225,215', '190,165,255'];
      var rkh = taskRowH();
      var rk = Math.max(0.72, Math.min(1, rkh / 60));
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        var r = taskRowRect(i);
        var done = taskDone(t), cl = taskClaimed(t);
        var glow = 0.5 + 0.5 * Math.sin(time * 3 + i);
        var cc = CAT_COL[t.cat] || CAT_COL[0];
        // 卡片：按分类上色，左侧方牌图标，已领的整块压暗
        if (cl) {
          zsCard(r, 12, { c1: 'rgba(70,90,95,0.24)', c2: 'rgba(10,26,30,0.70)', stroke: 'rgba(120,160,160,0.26)' });
        } else if (done) {
          zsCard(r, 12, {
            c1: 'rgba(' + cc + ',' + (0.30 + 0.14 * glow).toFixed(2) + ')', c2: 'rgba(12,28,32,0.72)',
            stroke: 'rgba(255,214,140,' + (0.60 + 0.30 * glow).toFixed(2) + ')'
          });
        } else {
          zsCard(r, 12, { c1: 'rgba(' + cc + ',0.44)', c2: 'rgba(8,26,32,0.66)', stroke: 'rgba(' + cc + ',0.50)' });
        }
        var tg = ['✦', '◈', '◎'][t.cat] || '✦';
        var tkS = r.h * 0.56;
        zsChip({ x: r.x + 16, y: r.y + (r.h - tkS) / 2, w: tkS, h: tkS }, tg, cc, { gs: 0.42, dim: cl });
        var txtX = r.x + 16 + tkS + 14;

        // 标题 / 说明（左栏）
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = cl ? 'rgba(150,180,180,0.75)' : 'rgba(230,255,248,0.98)';
        ctx.font = 'bold ' + Math.round(13 + 10 * rk) + 'px sans-serif';
        ctx.fillText(t.t, txtX, r.y + r.h * 0.30);
        ctx.fillStyle = cl ? 'rgba(130,160,160,0.62)' : 'rgba(215,238,232,0.92)';
        ctx.font = Math.round(11 + 7 * rk) + 'px sans-serif';
        ctx.fillText(t.d, txtX, r.y + r.h * 0.66);

        // 奖励（中栏）：核心 + 招募券
        var rewX = r.x + r.w * 0.40;
        var rewFs = Math.round(11 + 8 * rk);
        ctx.font = 'bold ' + rewFs + 'px sans-serif';
        ctx.fillStyle = cl ? 'rgba(190,170,120,0.62)' : 'rgba(255,246,214,0.99)';
        ctx.fillText('◈ ' + t.core, rewX, r.y + r.h * 0.34);
        ctx.fillStyle = cl ? 'rgba(150,190,200,0.62)' : 'rgba(196,248,255,0.99)';
        ctx.fillText('票 ' + t.tick, rewX, r.y + r.h * 0.68);

        // 进度条（右栏）：横到按钮左边为止，数字压在条的右端上方
        var br2 = taskBtnRect(i);
        var pbX = r.x + r.w * 0.56, pbW = br2.x - 18 - pbX, pbY = r.y + r.h * 0.62, pbH = Math.max(6, 9 * rk);
        ctx.fillStyle = cl ? 'rgba(90,120,120,0.30)' : 'rgba(28,58,64,0.62)';
        roundRect(pbX, pbY, pbW, pbH, pbH / 2, ctx.fillStyle);
        var pv = taskProg(t) / t.need;
        uiBar({ x: pbX, y: pbY, w: pbW, h: pbH }, pv, {
          c1: cl ? 'rgba(110,150,150,0.45)' : (done ? 'rgba(255,205,120,0.95)' : 'rgba(70,205,185,0.85)'),
          c2: cl ? 'rgba(140,175,175,0.55)' : (done ? 'rgba(255,240,190,0.98)' : 'rgba(150,255,235,0.95)')
        });
        ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillStyle = cl ? 'rgba(140,170,170,0.7)' : 'rgba(190,230,225,0.90)';
        ctx.font = Math.round(10 + 6 * rk) + 'px sans-serif';
        ctx.fillText(taskProg(t) + ' / ' + t.need, pbX + pbW, r.y + r.h * 0.30);

        // 按钮：已领 / 领取 / 前往
        zsBtn(br2, cl ? '已 领 取' : (done ? '领 取' : '前 往'), {
          tone: cl ? 'gray' : (done ? 'green' : 'blue'), fs: Math.round(12 + 7 * rk)
        });
      }

      // 空态卡
      var empAdd = 0;
      if (list.length === 0) {
        var emp = { x: padW, y: ct + ch * 0.245, w: fullW, h: ch * 0.150 };
        zsCard(emp, 14, { c1: 'rgba(38,86,96,0.30)', c2: 'rgba(8,24,30,0.56)', stroke: 'rgba(120,190,190,0.22)' });
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(190,232,228,0.90)';
        ctx.font = 'bold 22px sans-serif';
        ctx.fillText('这条线已经全部领完了', emp.x + emp.w / 2, emp.y + emp.h * 0.40);
        ctx.fillStyle = 'rgba(150,195,195,0.68)';
        ctx.font = '16px sans-serif';
        ctx.fillText('后面的任务一放出来，就会顶到这里', emp.x + emp.w / 2, emp.y + emp.h * 0.68);
      }

      // 「下一站」预告卡
      var nr = taskNextRect();
      var nxt = taskNextLocked();
      if (nxt) {
        zsCard(nr, 10, { c1: 'rgba(40,70,78,0.34)', c2: 'rgba(8,22,28,0.60)', stroke: 'rgba(120,170,170,0.24)' });
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(150,195,195,0.70)';
        ctx.font = '15px sans-serif';
        ctx.fillText('下一站', nr.x + 18, nr.y + nr.h / 2);
        ctx.fillStyle = 'rgba(205,232,228,0.86)';
        ctx.font = 'bold 18px sans-serif';
        ctx.fillText(nxt.t, nr.x + 90, nr.y + nr.h / 2);
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(140,178,178,0.55)';
        ctx.font = '14px sans-serif';
        ctx.fillText('完成上一条后出现', nr.x + nr.w - 18, nr.y + nr.h / 2);
      }
      // 底部说明
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(130,180,175,0.62)';
      ctx.font = '15px sans-serif';
      var hidN = taskHiddenCount();
      ctx.fillText(hidN > 0
        ? ('还有 ' + hidN + ' 条已放出的任务，领完上面这几条会依次顶上来')
        : '「前往」直接跳到对应页面　·　做完回来点「领取」拿核心与招募券',
        W / 2, taskTipY());

      // 这条线走到第几步：底部进度总览
      var lineAll = [];
      for (var li2 = 0; li2 < TASKS.length; li2++) if (TASKS[li2].cat === taskCat) lineAll.push(TASKS[li2]);
      if (lineAll.length > 0) {
        var railR = taskRailRect();
        zsCard(railR, 12, { c1: 'rgba(38,86,96,0.44)', c2: 'rgba(8,24,30,0.66)', stroke: 'rgba(120,190,190,0.34)' });
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = 'rgba(205,240,235,0.95)';
        ctx.font = 'bold 18px sans-serif';
        ctx.fillText(TASK_CATS[taskCat] + ' · 这条线共 ' + lineAll.length + ' 步', railR.x + 20, railR.y + railR.h * 0.28);
        ctx.textAlign = 'right';
        var doneN = 0;
        for (var dn0 = 0; dn0 < lineAll.length; dn0++) if (taskClaimed(lineAll[dn0])) doneN++;
        ctx.fillStyle = 'rgba(255,226,160,0.92)';
        ctx.font = 'bold 16px sans-serif';
        ctx.fillText('已完成 ' + doneN + ' / ' + lineAll.length, railR.x + railR.w - 20, railR.y + railR.h * 0.28);

        // 步点：领过的绿、放出来未完成的金、还压着的灰
        var stepW = (railR.w - 40) / lineAll.length;
        var many = lineAll.length > 12;
        var curIdx = -1;
        for (var si4 = 0; si4 < lineAll.length; si4++) if (!taskClaimed(lineAll[si4])) { curIdx = si4; break; }
        for (var si5 = 0; si5 < lineAll.length; si5++) {
          var stx = railR.x + 20 + si5 * stepW + stepW * 0.5;
          var sty = railR.y + railR.h * 0.70;
          var doneS = taskClaimed(lineAll[si5]), openS = taskUnlocked(lineAll[si5]);
          if (many) {
            var rad = Math.min(9, stepW * 0.30);
            ctx.beginPath();
            ctx.arc(stx, sty, rad, 0, Math.PI * 2);
            ctx.fillStyle = doneS ? 'rgba(120,225,175,0.92)'
              : (si5 === curIdx ? 'rgba(255,205,125,0.96)' : 'rgba(90,120,128,' + (openS ? 0.80 : 0.42) + ')');
            ctx.fill();
            if (si5 === curIdx) {
              ctx.strokeStyle = 'rgba(255,225,160,0.85)';
              ctx.lineWidth = 2;
              ctx.beginPath();
              ctx.arc(stx, sty, rad + 4, 0, Math.PI * 2);
              ctx.stroke();
            }
          } else {
            var cw4 = Math.min(36, stepW * 0.68);
            if (doneS) zsChip({ x: stx - cw4 / 2, y: sty - cw4 / 2, w: cw4, h: cw4 }, '✓', '120,225,175', { gs: 0.40 });
            else if (si5 === curIdx) {
              zsChip({ x: stx - cw4 / 2, y: sty - cw4 / 2, w: cw4, h: cw4 }, String(si5 + 1), '255,205,125', { gs: 0.40 });
              ctx.strokeStyle = 'rgba(255,225,160,0.75)';
              ctx.lineWidth = 3;
              ctx.strokeRect(stx - cw4 / 2 - 4, sty - cw4 / 2 - 4, cw4 + 8, cw4 + 8);
            } else {
              zsChip({ x: stx - cw4 / 2, y: sty - cw4 / 2, w: cw4, h: cw4 }, String(si5 + 1), '90,120,128', { gs: 0.40, dim: !openS });
            }
          }
        }
      }

      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    }

    /* ================= 局外总入口 ================= */
    function renderReady() {
      if (homeToast && homeToast.t > 0) homeToast.t -= 0.016;
      if (eqToast.t > 0) eqToast.t -= 0.016;
      if (powerToast.t > 0) powerToast.t -= 0.016;
      if (pullSheet) pullSheet.t += 0.016;
      if (homeTab !== lastHomeTab) {
        if (homeTab === 'equip' || homeTab === 'ship') {
          shipPowerFlash = 1.15;
          sfx('power', 0.62);
        }
        lastHomeTab = homeTab;
      }
      if (shipPowerFlash > 0) shipPowerFlash = Math.max(0, shipPowerFlash - 0.016);

      // 综合战力变化：不管是在装备、科技还是机体强化里提升，都在下一帧记账并弹 +N
      var pwNow = shipPowerOf(meta.ship);
      if (shownPower === null) shownPower = pwNow;
      else if (pwNow !== shownPower) {
        var pd2 = pwNow - shownPower;
        powerToast = {
          t: 1.8,
          txt: '战力 ' + (pd2 > 0 ? '+' : '-') + fmtPower(Math.abs(pd2)),
          col: pd2 >= 0 ? 'rgba(255,232,154,0.98)' : 'rgba(255,158,132,0.98)'
        };
        if (pd2 > 0) { shipPowerFlash = Math.max(shipPowerFlash, 1.0); sfx('power', 0.55); }
        else sfx('empty', 0.72);
        shownPower = pwNow;
      }

      ctx.fillStyle = 'rgba(2,10,12,0.86)';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      renderTopBar();
      if (typeof window !== 'undefined' && window.__bgdbg) {
        var ba = bgArt();
        ctx.fillStyle = '#ff0';
        ctx.font = 'bold 20px monospace';
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText('bg ' + (ba.ok ? 'ok' : 'no') + ' ' + (ba.el ? (ba.el.complete + '/' + ba.el.naturalWidth) : '-')
          + ' / ship ' + (SHIP_ART[meta.ship] && SHIP_ART[meta.ship].ok ? 'ok' : 'no')
          + ' h=' + (SHIP_ART[meta.ship] && SHIP_ART[meta.ship].el ? SHIP_ART[meta.ship].el.naturalHeight : 0), 12, 84);
      }

      // 体验卡到点在局外也要自动退：玩家可能一直停在机库/福利页
      if (meta.trialShip >= 0 && trialCheck()) {
        homeToast = { t: 2.6, gain: 0, txt: '典藏体验已结束，已换回原舰' };
      }

      if (homeTab === 'fight') pageFight();
      else if (homeTab === 'stage') pageStageSel();
      else if (homeTab === 'equip') pageEquip();
      else if (homeTab === 'tech') pageTech();
      else if (homeTab === 'ship') pageShip();
      else if (homeTab === 'codex') pageCodex();
      else if (homeTab === 'recycle') pageRecycle();
      else if (homeTab === 'task') pageTask();
      else if (homeTab === 'gift') pageGift();
      else pageShop();

      renderBottomNav();

      // 战力提升飘字：放在顶栏下方右侧，装备页不会压住左侧的综合战力牌
      if (powerToast.t > 0) {
        var pta = Math.min(1, powerToast.t * 2.2);
        var pty = H * 0.069 - (1 - Math.min(1, powerToast.t / 1.8)) * 6;
        ctx.save();
        ctx.globalAlpha = pta;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = 'bold 24px sans-serif';
        ctx.strokeStyle = 'rgba(0,0,0,0.55)';
        ctx.lineWidth = 3;
        ctx.strokeText(powerToast.txt, W * 0.68, pty);
        ctx.fillStyle = powerToast.col;
        ctx.fillText(powerToast.txt, W * 0.68, pty);
        ctx.restore();
      }

      // 招募结果浮在最上层：抽完先看完这 10 张，再谈别的
      drawPullSheet();

      // 到账提示：跨页共用一个位置，浮在最上层
      if (homeToast && homeToast.t > 0) {
        var ha2 = Math.min(1, homeToast.t * 1.6);
        ctx.save();
        ctx.globalAlpha = ha2;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        var htY = H * 0.088 + H * 0.02;
        if (homeToast.gain > 0) {
          ctx.font = 'bold 28px sans-serif';
          ctx.fillStyle = 'rgba(255,235,160,0.98)';
          ctx.fillText('◈ +' + homeToast.gain + ' 已入账', W / 2, homeToast.txt ? htY - 22 : htY);
        }
        // 新解锁提示：金色小字，指玩家去主页下方那块副本入口
        if (homeToast.txt) {
          ctx.font = 'bold 24px sans-serif';
          ctx.fillStyle = 'rgba(255,214,140,0.98)';
          ctx.fillText(homeToast.txt, W / 2, homeToast.gain > 0 ? htY + 18 : htY);
        }
        ctx.restore();
      }

      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
    function buyTech(i) {
      var t = TECH[i];
      var cur = meta.tech[t.id];
      if (cur >= t.max) return false;
      var cost = techCost(t);
      if (meta.cores < cost) return false;
      meta.cores -= cost;
      meta.tech[t.id] = cur + 1;
      saveMeta();
      sfx('kill', 0.8);
      return true;
    }
    function techRowAt(x, y) {
      for (var i = 0; i < TECH.length; i++) {
        if (inRect(techRect(i), x, y)) return i;
      }
      return -1;
    }
    // 一键洗练：跳过已锁定、已有待裁决的部位，核心够的就各洗一次
    function oneKeyReroll() {
      var n = 0;
      for (var i = 0; i < EQ_SLOTS.length; i++) {
        if (meta.eqLock[i] || eqPending[i]) continue;
        if (meta.cores < eqCostOf(i)) continue;
        if (rerollEq(i) >= 0) n++;
      }
      if (n === 0) {
        eqToast = { t: 1.3, txt: '没有可洗的部位（核心不够 / 都已锁定）', col: 'rgba(255,150,120,0.95)' };
        sfx('empty', 0.9);
        return;
      }
      eqToast = { t: 1.6, txt: '洗出 ' + n + ' 个结果，逐个裁决', col: 'rgba(190,255,235,0.98)' };
      sfx('kill', 0.9);
    }
    // 飞船卡：已解锁 = 直接装备；未解锁 = 花核心买下来并装备
    function pickShipCard(i) {
      if (meta.ships.indexOf(i) >= 0) {
        if (meta.ship !== i) { meta.ship = i; saveMeta(); shipPowerFlash = 1.0; sfx('power', 0.62); }
        return;
      }
      // 体验卡里的船也能直接换上
      if (trialOnShip(i)) {
        if (meta.ship !== i) { meta.ship = i; saveMeta(); shipPowerFlash = 1.0; sfx('power', 0.62); }
        return;
      }
      var sb = SHIPS[i];
      // 典藏舰不受核心摆布：只能在商店拿碎片换，这条分支必须挡死
      if (sb.frag) {
        eqToast = { t: 1.5, txt: '典藏舰只能用碎片兑换（' + sb.frag + ' 枚）', col: 'rgba(255,170,140,0.95)' };
        sfx('empty', 0.9);
        return;
      }
      if (meta.bestStage < (sb.req || 0)) {
        eqToast = { t: 1.5, txt: '还要通关第 ' + sb.req + ' 关才能解锁', col: 'rgba(255,170,140,0.95)' };
        sfx('empty', 0.9);
        return;
      }
      if (meta.cores < sb.cost) { sfx('empty', 0.9); return; }
      meta.cores -= sb.cost;
      meta.ships.push(i);
      meta.ship = i;
      saveMeta();
      shipPowerFlash = 1.1;
      sfx('kill', 1.0);
      sfx('power', 0.72);
    }
    function cycleGear() {
      meta.gear = (meta.gear + 1) % GEARS.length;
      saveMeta();
      sfx('hit', 0.8);
    }
    function cycleCore() {
      meta.core = (meta.core + 1) % CORE_SKINS.length;
      saveMeta();
      sfx('hit', 0.8);
    }
    function toggleMode() {
      mode = mode === 'stage' ? 'endless' : 'stage';
      sfx('hit', 0.8);
    }
    /* ---------------- 装备页长按 ----------------
     * 点一下 = 干活（洗练/升级/穿），按住 0.5 秒 = 看这件装备到底有什么。
     * 所以点击延迟到「抬手」才结算：想读说明就不会被顺手把钱洗掉。
     * ---------------------------------------------------------- */
    var eqHold = null, eqTip = null, scrapAsk = null;
    function eqHitAt(x, y) {
      // 分解确认浮层开着时，只认它自己的两个按钮；点别处 = 取消
      if (scrapAsk) {
        if (inRect(scrapYesRect(), x, y)) return { kind: 'scrapYes', i: scrapAsk.i };
        if (inRect(scrapNoRect(), x, y)) return { kind: 'scrapNo', i: -1 };
        return { kind: 'scrapBlock', i: -1 };
      }
      for (var i = 0; i < 6; i++) if (inRect(eqLockRect(i), x, y)) return { kind: 'lock', i: i };
      if (inRect(shipUpBarRect(), x, y)) return { kind: 'shipUp', i: -1 };
      for (var u = 0; u < 6; u++) if (inRect(eqUpRect(u), x, y)) return { kind: 'up', i: u };
      if (eqPendIndex() >= 0) {
        if (inRect(eqKeepRect(), x, y)) return { kind: 'keep', i: -1 };
        if (inRect(eqTakeRect(), x, y)) return { kind: 'take', i: -1 };
      }
      for (var s = 0; s < 6; s++) if (inRect(equipSlotRect(s), x, y)) return { kind: 'slot', i: s };
      if (inRect(eqOneKeyRect(), x, y)) return { kind: 'onekey', i: -1 };
      if (inRect(eqBestRect(), x, y)) return { kind: 'best', i: -1 };
      for (var b = 0; b < 12; b++) {
        if (inRect(eqScrapRect(b), x, y)) return { kind: 'scrap', i: b };
        if (inRect(eqBagRect(b), x, y)) return { kind: 'bag', i: b };
      }
      return null;
    }
    function eqTapAct(kind, i) {
      if (kind === 'shipUp') {
        var sres = upShip(meta.ship);
        if (sres === -2) { sfx('empty', 0.85); eqToast = { t: 1.2, txt: '这艘已经满级了', col: 'rgba(255,206,120,0.95)' }; }
        else if (sres < 0) { sfx('empty', 0.85); eqToast = { t: 1.2, txt: '核心不够（需要 ◈ ' + shipUpCost(meta.ship) + '）', col: 'rgba(255,150,120,0.95)' }; }
        else { sfx('kill', 1.0); eqToast = { t: 1.5, txt: (SHIPS[meta.ship] || SHIPS[0]).name + ' 强化到 Lv ' + sres + '　伤害 +' + sres * 5 + '%', col: 'rgba(190,255,225,0.98)' }; }
        return;
      }
      if (kind === 'lock') { toggleEqLock(i); return; }
      if (kind === 'up') {
        var ures = upEq(i);
        if (ures === -1) { sfx('empty', 0.85); eqToast = { t: 1.2, txt: '核心不够，还差 ◈' + (eqUpCost(i) - meta.cores), col: 'rgba(255,160,120,0.95)' }; }
        else if (ures === -2) { sfx('empty', 0.85); eqToast = { t: 1.2, txt: '已满级 Lv' + EQ_MAX_LV, col: 'rgba(190,255,235,0.98)' }; }
        else if (ures === -3) { sfx('empty', 0.85); }
        else { eqToast = { t: 1.4, txt: EQ_SLOTS[i].name + ' 升到 Lv ' + ures, col: 'rgba(190,255,235,0.98)' }; }
        return;
      }
      if (kind === 'keep') { var pi1 = eqPendIndex(); if (pi1 >= 0) keepEq(pi1); return; }
      if (kind === 'take') { var pi3 = eqPendIndex(); if (pi3 >= 0) acceptEq(pi3); return; }
      if (kind === 'slot') { pickEq(i); return; }
      if (kind === 'onekey') { oneKeyReroll(); return; }
      if (kind === 'best') {
        var br3 = bestDress();
        eqToast = br3.changed > 0
          ? { t: 1.6, txt: '换上了 ' + br3.changed + ' 件更顺手的装备' + (br3.scraped ? '，多余折 ◈' + br3.scraped : ''), col: 'rgba(190,255,235,0.98)' }
          : { t: 1.4, txt: '身上这套已经挑不出更好的了' + (br3.scraped ? '，多余折 ◈' + br3.scraped : ''), col: 'rgba(190,220,235,0.9)' };
        return;
      }
      if (kind === 'scrap') {
        if (i >= meta.bag.length) { sfx('empty', 0.85); return; }
        scrapAsk = { i: i };                    // 先问一句，不直接动手
        sfx('hit', 0.7);
        return;
      }
      if (kind === 'scrapYes') {
        if (i < meta.bag.length) {
          var gv = scrapBag(i);
          eqToast = { t: 1.4, txt: '已分解，回收 ◈' + gv, col: 'rgba(255,214,150,0.95)' };
        }
        scrapAsk = null;
        return;
      }
      if (kind === 'scrapNo' || kind === 'scrapBlock') { scrapAsk = null; sfx('hit', 0.6); return; }
      if (kind === 'bag') {
        if (i >= meta.bag.length) { sfx('empty', 0.85); return; }
        var es3 = equipFromBag(i);
        eqToast = es3 >= 0
          ? { t: 1.5, txt: '已穿上 ' + EQ_SLOTS[es3].name + ' 装备', col: 'rgba(190,255,235,0.98)' }
          : { t: 1.2, txt: '这件没装上', col: 'rgba(255,150,120,0.95)' };
        return;
      }
    }

    function pickEq(i) {
      var r = rerollEq(i);
      if (r === -2) {
        eqToast = { t: 1.2, txt: EQ_SLOTS[i].name + ' 已锁定，先点锁解锁', col: 'rgba(255,206,120,0.95)' };
        sfx('empty', 0.9);
        return;
      }
      if (r < 0) {
        eqToast = {
          t: 1.2, txt: '核心不够（需要 ◈ ' + eqCostOf(i) + '）',
          col: 'rgba(255,150,120,0.95)'
        };
        sfx('empty', 0.9);
        return;
      }
      var rr = EQ_RAR[r];
      eqToast = { t: 1.4, txt: '洗出 ' + rr.name + '，下面选保留还是采用', col: rr.light + '1)' };
    }

    // 飞船行：左侧点击 = 在已解锁的飞船之间切换；右侧「解锁 xxx」= 花核心买新的。
    // 原来合成一个点击，结果攒够核心时每点一次就被强制买船，想切回旧船都切不了
    function cycleShip() {
      if (meta.ships.length <= 1) return;
      var curIdx = meta.ships.indexOf(meta.ship);
      if (curIdx < 0) curIdx = 0;
      meta.ship = meta.ships[(curIdx + 1) % meta.ships.length];
      saveMeta();
      sfx('hit', 0.8);
    }
    function cheapestLockedShip() {
      var locked = -1;
      for (var i = 0; i < SHIPS.length; i++) {
        if (meta.ships.indexOf(i) < 0 && (locked < 0 || SHIPS[i].cost < SHIPS[locked].cost)) locked = i;
      }
      return locked;
    }
    function buyShip() {
      var li = cheapestLockedShip();
      if (li < 0) return false;
      if (meta.bestStage < (SHIPS[li].req || 0)) return false;   // 进度不够：光有钱也不给买
      if (meta.cores < SHIPS[li].cost) return false;
      meta.cores -= SHIPS[li].cost;
      meta.ships.push(li);
      meta.ship = li;
      saveMeta();
      sfx('kill', 1.0);
      return true;
    }

    // 开局操作提示：只在进局后头两秒半出现，淡出，不留在主页
    function renderStartHint() {
      if (hintT <= 0) return;
      var a = hintT > 1.2 ? 1 : hintT / 1.2;
      ctx.save();
      ctx.globalAlpha = a * 0.88;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.shadowColor = 'rgba(0,6,8,0.92)';
      ctx.shadowBlur = 12;
      ctx.fillStyle = 'rgba(195,255,242,0.95)';
      ctx.font = 'bold 30px sans-serif';
      ctx.fillText('全屏拖动走位　·　自动 360° 开火', W / 2, H * 0.545);
      ctx.restore();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    /* ---------------- 局内暂停 ---------------- */
    // 横屏收紧：右上角 44×44 方块，和顶部 HUD 的 pad 对齐
    function pauseRect() { return { x: W - 34 - 44, y: 42 + 30, w: 44, h: 44 }; }

    /* ---------------- 自动战斗（测试用，只在本局生效，不进存档） --------------
     * 干三件事：
     *   1) 自动按推荐打分选卡（就是三选一界面上标★的那张）
     *   2) 自动躲弹走位（在候选网格里挑一个离弹幕和怪都不近的点）
     *   3) 终极技充能满了自动放
     * 开关只在局内右上角，AUTO 亮起就是开着。
     */
    function autoBtnRect() {
      var pr = pauseRect();
      return { x: pr.x - 70, y: pr.y, w: 62, h: pr.h };
    }
    var AUTO_GX = [0.10, 0.30, 0.50, 0.70, 0.90];
    var AUTO_GY = [0.18, 0.32, 0.46, 0.60, 0.74, 0.86];
    // 挑一个「最不危险」的落点：离敌弹远、离怪远、顺路吃经验珠、尽量待在下方
    function autoDrive(dt) {
      if (autoCool > 0) { autoCool -= dt; return; }
      if (ultReady() && ultFx <= 0.02) fireUlt();
      var bestX = autoTX, bestY = autoTY, bestS = -1e9;
      for (var gx = 0; gx < AUTO_GX.length; gx++) {
        for (var gy = 0; gy < AUTO_GY.length; gy++) {
          var px = camX + W * AUTO_GX[gx], py = camY + H * AUTO_GY[gy];   // 大地图：网格点按「视野」铺，再平移到世界坐标
          var s = -Math.abs(py / H - 0.5) * 60;   // 割草肉鸽：全屏自由移动，越靠画面中部越好（不再偏好贴底）
          var bi, bb, bd2;
          for (bi = 0; bi < eBullets.active.length; bi++) {
            bb = eBullets.active[bi];
            if (!bb || !bb._active) continue;
            bd2 = (bb.x - px) * (bb.x - px) + (bb.y - py) * (bb.y - py);
            if (bd2 < 310 * 310) s -= (310 * 310 - bd2) / 620;
          }
          var ei, en2, ed2, rr;
          for (ei = 0; ei < enemies.active.length; ei++) {
            en2 = enemies.active[ei];
            if (!en2 || !en2._active) continue;
            rr = (en2.r || 30) + 92;
            ed2 = (en2.x - px) * (en2.x - px) + (en2.y - py) * (en2.y - py);
            if (ed2 < rr * rr) s -= (rr * rr - ed2) / 320;
          }
          var oi, ob2, od2;
          for (oi = 0; oi < orbs.active.length; oi++) {
            ob2 = orbs.active[oi];
            if (!ob2 || !ob2._active) continue;
            od2 = (ob2.x - px) * (ob2.x - px) + (ob2.y - py) * (ob2.y - py);
            if (od2 < 430 * 430) s += (430 * 430 - od2) / 9000;
          }
          s -= Math.abs(px - player.x) / W * 55;
          if (s > bestS) { bestS = s; bestX = px; bestY = py; }
        }
      }
      var lp = Math.min(1, dt * 7);
      autoTX += (bestX - autoTX) * lp;
      autoTY += (bestY - autoTY) * lp;
      autoWhy = 'grid ' + Math.round(bestX) + ',' + Math.round(bestY);
      // 不走 setPointer：那条路会再过一遍按钮判定，每帧都当成一次「新按下」
      pointer.x = autoTX;
      pointer.y = autoTY + CFG.playerOffsetY;
      pointer.active = true;
      pointer.auto = true;
    }
    function pauseBtnRect(i) {
      var f = Math.max(0.82, Math.min(1, H / 607));
      var w = Math.round(520 * f), h = Math.round(64 * f), gap = Math.round(14 * f);
      return { x: (W - w) / 2, y: Math.round(H * 0.44) + i * (h + gap), w: w, h: h };
    }
    function pauseBtnAt(x, y) {
      for (var i = 0; i < 3; i++) {
        if (inRect(pauseBtnRect(i), x, y)) return i;
      }
      return -1;
    }
    // 中途退出：按当前得分折算核心入账（没有通关那份），不会白打
    function quitToHome() {
      lastCoreGain = earnCores();
      meta.cores += lastCoreGain;
      if (mode === 'endless' && wave > (meta.bestEndless || 0)) meta.bestEndless = wave;
      if (score > best) { best = score; storage.set('deepsea_best', String(best)); }
      saveMeta();
      goHome();
    }
    function renderPaused() {
      ctx.fillStyle = 'rgba(2,10,12,0.68)';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      var pf = Math.max(0.82, Math.min(1, H / 607));
      // 半透明面板衬底：把后面的 HUD 数字压住，标题不再和「得分」重叠
      var pp = { x: W / 2 - 300 * pf, y: H * 0.12, w: 600 * pf, h: H * 0.78 };
      ctx.fillStyle = 'rgba(6,22,28,0.82)';
      roundRect(pp.x, pp.y, pp.w, pp.h, 20, ctx.fillStyle);
      ctx.strokeStyle = 'rgba(120,210,205,0.35)';
      ctx.lineWidth = 2;
      ctx.strokeRect(pp.x, pp.y, pp.w, pp.h);
      ctx.fillStyle = 'rgba(195,255,240,0.98)';
      ctx.font = 'bold ' + Math.round(48 * pf) + 'px sans-serif';
      ctx.fillText('已 暂 停', W / 2, H * 0.215);

      ctx.font = Math.round(23 * pf) + 'px sans-serif';
      ctx.fillStyle = 'rgba(165,215,210,0.85)';
      ctx.fillText(mode === 'endless'
        ? ('无尽 · 第 ' + wave + ' 波　得分 ' + score)
        : ('第 ' + stage + ' 关 · ' + Math.min(wave, STAGE_WAVES) + '/' + STAGE_WAVES + ' 波　得分 ' + score),
        W / 2, H * 0.285);

      ctx.font = Math.round(19 * pf) + 'px sans-serif';
      ctx.fillStyle = 'rgba(255,225,170,0.9)';
      ctx.fillText('中途退出按当前得分结算 ◈ ' + earnCores(), W / 2, H * 0.340);

      var labels = ['继续游戏', '重新开始', '返回主页'];
      for (var i = 0; i < 3; i++) {
        var r = pauseBtnRect(i);
        var hot = i === 0;
        ctx.fillStyle = hot ? 'rgba(255,190,110,0.14)' : 'rgba(34,66,74,0.34)';
        roundRect(r.x, r.y, r.w, r.h, 14, ctx.fillStyle);
        ctx.strokeStyle = hot ? 'rgba(255,205,140,0.7)' : 'rgba(120,180,185,0.4)';
        ctx.lineWidth = 3;
        ctx.strokeRect(r.x, r.y, r.w, r.h);
        ctx.fillStyle = hot ? 'rgba(255,240,205,0.98)' : 'rgba(200,232,232,0.9)';
        ctx.font = 'bold ' + Math.round(r.h * 0.46) + 'px sans-serif';
        ctx.fillText(labels[i], r.x + r.w / 2, r.y + r.h / 2);
      }
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    function drawStarShape(cx, cy, r, on) {
      // 五角星：亮 = 金实心带边，暗 = 只有一圈虚线轮廓
      ctx.save();
      ctx.beginPath();
      for (var i = 0; i < 10; i++) {
        var rad = (i % 2 === 0) ? r : r * 0.44;
        var ang = -Math.PI / 2 + i * Math.PI / 5;
        var px2 = cx + Math.cos(ang) * rad, py2 = cy + Math.sin(ang) * rad;
        if (i === 0) ctx.moveTo(px2, py2); else ctx.lineTo(px2, py2);
      }
      ctx.closePath();
      if (on) {
        ctx.fillStyle = 'rgba(255,214,120,0.98)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(120,70,18,0.85)';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,250,225,0.65)';
        ctx.beginPath();
        ctx.arc(cx - r * 0.22, cy - r * 0.24, r * 0.20, 0, TAU);
        ctx.fill();
      } else {
        ctx.strokeStyle = 'rgba(150,190,190,0.32)';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.restore();
    }

    // 结算页（横屏）：标题/分数/星级/战报/核心与广告/掉落卡/构筑摘要/两按钮，自上而下一条竖轴
    function renderOver() {
      var f = Math.max(0.82, Math.min(1, H / 607));
      ctx.fillStyle = 'rgba(2,10,12,0.93)';
      ctx.fillRect(0, 0, W, H);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = winFlag ? 'rgba(255,215,140,0.98)' : 'rgba(255,170,110,0.98)';
      ctx.font = 'bold ' + Math.round(Math.min(64 * f, H * 0.10)) + 'px sans-serif';
      ctx.fillText(mode === 'endless'
        ? '无尽 · 第 ' + wave + ' 波'
        : (winFlag ? '第 ' + stage + ' 关 通关' : '光灭了'), W / 2, H * 0.105);

      ctx.fillStyle = 'rgba(205,255,245,0.95)';
      ctx.font = 'bold ' + Math.round(Math.min(84 * f, H * 0.135)) + 'px sans-serif';
      ctx.fillText(String(score), W / 2, H * 0.225);

      // 主线通关：三颗星按本局得分评，一星=打通，三星要打到高分
      var isStageWin = winFlag && mode === 'stage' && !dungeon;

      // 通关顺带把招募券赚到了：结算页第一眼就说清楚
      if (winFlag && !dungeon) {
        var tr = { x: W * 0.5 - W * 0.26, y: H * 0.325 - H * 0.028, w: W * 0.52, h: H * 0.056 };
        ctx.fillStyle = 'rgba(255,210,140,0.14)';
        roundRect(tr.x, tr.y, tr.w, tr.h, 12, ctx.fillStyle);
        ctx.strokeStyle = 'rgba(255,215,150,0.55)';
        ctx.lineWidth = 2;
        ctx.strokeRect(tr.x, tr.y, tr.w, tr.h);
        ctx.fillStyle = 'rgba(255,235,190,0.98)';
        ctx.font = 'bold ' + Math.round(20 * f) + 'px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('招募券 +' + PULL_TICK_PER_STAGE + '　现有 ' + (meta.gachaTick || 0) + ' 张　▸ 星海招募', W / 2, H * 0.325);
      }

      if (isStageWin) {
        var yS = H * 0.382;
        var sr3 = Math.min(W * 0.030, H * 0.040);
        for (var si3 = 0; si3 < 3; si3++) {
          drawStarShape(W / 2 + (si3 - 1) * sr3 * 2.6, yS, sr3, lastStars > si3);
        }
      }

      if (!isStageWin) {
        ctx.font = Math.round(22 * f) + 'px sans-serif';
        ctx.fillStyle = 'rgba(150,215,210,0.8)';
        ctx.fillText(winFlag
          ? '守住这一关 · Lv ' + level
          : (mode === 'endless'
            ? '推到第 ' + wave + ' 波 · Lv ' + level
            : '抵达第 ' + stage + ' 关 · Lv ' + level), W / 2, H * 0.432);
      } else {
        var bTxt, bCol;
        if (lastFirstBonus) {
          bTxt = '首通奖励　◈ +' + lastFirstBonus + '　碎片 +15';
          bCol = 'rgba(255,226,150,0.98)';
        } else if (lastNewStar) {
          bTxt = '星级纪录刷新　★ ' + lastStars + ' / 3';
          bCol = 'rgba(190,255,230,0.95)';
        } else {
          bTxt = '本关 ' + lastStars + ' / 3 星　三星门槛 ' + star3Score(stage) + ' 分';
          bCol = 'rgba(160,210,208,0.82)';
        }
        ctx.fillStyle = bCol;
        ctx.font = 'bold ' + Math.round(20 * f) + 'px sans-serif';
        ctx.fillText(bTxt, W / 2, H * 0.432);
      }
      ctx.font = Math.round(20 * f) + 'px sans-serif';
      ctx.fillStyle = 'rgba(150,215,210,0.8)';
      ctx.fillText('已通关 ' + clearedStages() +
        ' / ' + MAX_STAGE + '　最高分 ' + best, W / 2, H * 0.478);

      // 局外结算：核心收益（居中偏左）+ 广告翻倍按钮（居中偏右），同一行
      if (lastCoreGain > 0) {
        var ar5 = adRect();
        var coreLineH = 56, coreY = H * 0.545;
        ctx.font = 'bold ' + Math.round(20 * f) + 'px sans-serif';
        ctx.fillStyle = 'rgba(255,225,170,0.95)';
        ctx.textAlign = 'center';
        ctx.fillText('获得 ◈ ' + (lastCoreGain * (adUsed ? 2 : 1)) + ' 核心（共 ' + meta.cores + '）',
          W / 2, coreY + coreLineH / 2);
        // 广告位：每局一次，看一条激励视频把本局核心翻倍
        ctx.fillStyle = adUsed ? 'rgba(40,60,58,0.30)' : 'rgba(255,190,110,0.16)';
        roundRect(ar5.x, ar5.y, ar5.w, ar5.h, 10, ctx.fillStyle);
        ctx.strokeStyle = adUsed ? 'rgba(110,150,145,0.35)' : 'rgba(255,205,140,' + (0.55 + 0.35 * Math.sin(time * 4)) + ')';
        ctx.lineWidth = 2;
        ctx.strokeRect(ar5.x, ar5.y, ar5.w, ar5.h);
        ctx.textAlign = 'center';
        ctx.fillStyle = adUsed ? 'rgba(140,180,175,0.75)' : 'rgba(255,240,205,0.98)';
        ctx.font = 'bold ' + Math.round(17 * f) + 'px sans-serif';
        ctx.fillText(adUsed ? '已领取 ✓' : '看广告 再领一份', ar5.x + ar5.w / 2, ar5.y + ar5.h / 2);
        ctx.textAlign = 'center';
      }

      // 打完了掉了什么：一件一张卡，部位 / 品质 / 套装 / 数值 全在上面
      var hasDrops = winFlag && lastDrops.length;
      if (hasDrops) {
        var dn2 = Math.min(3, lastDrops.length);
        var gapD = W * 0.024;
        var cw = Math.min(W * 0.30, (W * 0.90 - gapD * (dn2 - 1)) / dn2);
        var ch = H * 0.105;
        var x0 = W / 2 - (cw * dn2 + gapD * (dn2 - 1)) / 2;
        var y0 = H * 0.600;
        var dk2 = Math.max(0.76, Math.min(1, ch / 68));
        for (var di = 0; di < dn2; di++) {
          var dp = lastDrops[di];
          var rrD = EQ_RAR[dp.r] || EQ_RAR[0];
          var sD = (dp.st === undefined || dp.st === null) ? -1 : (dp.st | 0);
          var cxD = x0 + di * (cw + gapD);
          // 品质底色 → 套装色叠一层 → 套装底纹，三层一起才是「这件长什么样」
          ctx.fillStyle = rrD.col + '0.16)';
          roundRect(cxD, y0, cw, ch, 10, ctx.fillStyle);
          if (sD >= 0) {
            ctx.fillStyle = EQ_SETS[sD].col + '0.09)';
            roundRect(cxD, y0, cw, ch, 10, ctx.fillStyle);
            drawSetPattern(sD, { x: cxD + 3, y: y0 + 3, w: cw - 6, h: ch - 6 }, 0.10);
          }
          ctx.strokeStyle = rrD.light + '0.92)';
          ctx.lineWidth = dp.q > 1 ? 3 : 2;
          ctx.strokeRect(cxD, y0, cw, ch);
          // 徽记固定在左上，别挤文字
          drawSetBadge(sD, cxD + 26, y0 + ch * 0.30, 13 * dk2, 0.95,
            sD >= 0 ? EQ_SETS[sD].col + '1)' : 'rgba(170,205,215,0.8)');
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillStyle = rrD.light + '1)';
          ctx.font = 'bold ' + Math.round(22 * dk2) + 'px sans-serif';
          ctx.fillText(EQ_SLOTS[dp.slot].name, cxD + 48, y0 + ch * 0.30);
          // 套装名 + 品质 + 这件自己的等级
          ctx.fillStyle = sD >= 0 ? EQ_SETS[sD].col + '0.98)' : 'rgba(170,205,212,0.72)';
          ctx.font = Math.round(14 * dk2) + 'px sans-serif';
          ctx.fillText((sD >= 0 ? EQ_SETS[sD].nm : '散件') + ' · ' + rrD.name +
            ((dp.lv || 0) > 0 ? ' Lv' + dp.lv : ''), cxD + 14, y0 + ch * 0.59);
          // 主数值 + 强化标
          ctx.fillStyle = 'rgba(246,255,255,0.97)';
          ctx.font = 'bold ' + Math.round(19 * dk2) + 'px sans-serif';
          ctx.fillText(eqReadout(dp.slot, dp).txt + (dp.q > 1 ? ' ◆' : ''), cxD + 14, y0 + ch * 0.85);
        }
        // 说明行：副本标明出处，主线提示去哪穿
        var noteD = lastDungeonNote ? (lastDungeonNote + ' · 已进背包')
          : '爆出 ' + dn2 + ' 件　→ 装备页穿上';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = lastDungeonNote ? 'rgba(255,222,160,0.9)' : 'rgba(190,245,230,0.8)';
        ctx.font = Math.round(17 * f) + 'px sans-serif';
        ctx.fillText(noteD, W / 2, y0 + ch + 16 * f);
        if (lastDrops.length > 3) {
          ctx.fillStyle = 'rgba(170,205,205,0.6)';
          ctx.font = Math.round(14 * f) + 'px sans-serif';
          ctx.fillText('背包里还有 ' + (lastDrops.length - 3) + ' 件', W / 2, y0 + ch + 16 * f + 20 * f);
        }
      }

      // 这一局的构筑摘要
      if (!hasDrops) {
        var mainName = '光刺', mainV = -1;
        for (var i = 0; i < UPGRADES.length; i++) {
          var u = UPGRADES[i];
          if (lv[u.id] > mainV) { mainV = lv[u.id]; mainName = u.name; }
        }
        ctx.font = Math.round(20 * f) + 'px sans-serif';
        ctx.fillStyle = 'rgba(140,220,205,0.85)';
        var line = '本局主线：' + (mainV > 0 ? mainName + ' ' + mainV + '/3' : '没有成型');
        ctx.fillText(line, W / 2, H * 0.615);

        // 五流派的点级横排
        var total = UPGRADES.length;
        var gap = 56, startX = W / 2 - (total - 1) * gap / 2;
        for (var j = 0; j < total; j++) {
          var uu = UPGRADES[j];
          var done = lv[uu.id];
          var cx = startX + j * gap, cy = H * 0.675;
          for (var d = 0; d < MAX_LV; d++) {
            var lit = d < done;
            ctx.fillStyle = lit
              ? (d >= 4 ? 'rgba(255,215,140,0.95)' : 'rgba(90,240,205,0.9)')
              : 'rgba(255,255,255,0.14)';
            ctx.beginPath();
            ctx.arc(cx - (MAX_LV - 1) * 3 + d * 6, cy, 3.2, 0, TAU);
            ctx.fill();
          }
        }
      } else {
        // 有掉落时整段收起，但留一行极简战报
        var mainName2 = '光刺', mainV2 = -1, pts2 = 0;
        for (var ii = 0; ii < UPGRADES.length; ii++) {
          var u2 = UPGRADES[ii];
          pts2 += lv[u2.id] || 0;
          if (lv[u2.id] > mainV2) { mainV2 = lv[u2.id]; mainName2 = u2.name; }
        }
        ctx.textAlign = 'center';
        ctx.font = Math.round(15 * f) + 'px sans-serif';
        ctx.fillStyle = 'rgba(140,220,205,0.55)';
        ctx.fillText('本局构筑　' + (mainV2 > 0 ? mainName2 + ' Lv' + mainV2 : '没有成型') + '　·　流派点 ' + pts2,
          W / 2, H * 0.785);
      }

      // 两个按钮：左边回主页，右边直接再来一局
      var btns = [
        { txt: '返回主页', sub: '升级装备再打', col: 'rgba(90,240,205,' },
        { txt: dungeon ? '再刷一次' : (mode === 'endless' ? '再来一局' : '再打一关'),
          sub: dungeon ? '同一层再打一遍' : (mode === 'endless' ? '继续冲波数' : '直接进下一关'),
          col: 'rgba(255,205,140,' }
      ];
      for (var bi2 = 0; bi2 < 2; bi2++) {
        var rr2 = overBtnRect(bi2);
        var bb = btns[bi2];
        var glow = 0.5 + 0.5 * Math.sin(time * 3 + bi2 * 1.6);
        ctx.fillStyle = bb.col + '0.12)';
        roundRect(rr2.x, rr2.y, rr2.w, rr2.h, 14, ctx.fillStyle);
        ctx.strokeStyle = bb.col + (0.55 + 0.35 * glow) + ')';
        ctx.lineWidth = 2;
        ctx.strokeRect(rr2.x, rr2.y, rr2.w, rr2.h);
        ctx.textAlign = 'center';
        ctx.fillStyle = bb.col + '0.98)';
        ctx.font = 'bold ' + Math.round(rr2.h * 0.42) + 'px sans-serif';
        ctx.fillText(bb.txt, rr2.x + rr2.w / 2, rr2.y + rr2.h * 0.37);
        ctx.font = Math.round(rr2.h * 0.25) + 'px sans-serif';
        ctx.fillStyle = 'rgba(210,240,235,0.6)';
        ctx.fillText(bb.sub, rr2.x + rr2.w / 2, rr2.y + rr2.h * 0.74);
      }
    }

    // 结算的两个按钮热区（渲染和点击共用）
    /* ---------------- 激励视频广告位（纯 IAA，不做任何内购） ----------------
     * 入口只做回调：真实广告由入口层接 wx.createRewardedVideoAd，
     * 这里不碰 SDK，拿不到回调时按「播放成功」走，方便本地试玩。
     * ---------------------------------------------------------------- */
    var adUsed = false;          // 本局是否已经用过广告翻倍
    function adRect() {
      // 与「获得 ◈ N 核心」同一行，贴在右侧
      var f = Math.max(0.82, Math.min(1, H / 607));
      var h = Math.round(42 * f), w = Math.round(250 * f);
      return { x: W / 2 + 220 * f, y: H * 0.545 - h / 2, w: w, h: h };
    }
    function takeAdBonus() {
      if (adUsed) return;
      adUsed = true;
      meta.cores += lastCoreGain;      // 已经入账过一次，再加一次就是双倍
      saveMeta();
      sfx('kill', 1.0);
    }
    function requestAd() {
      if (adUsed) return;
      if (typeof opts.onAd === 'function') {
        var done = false;
        opts.onAd('doubleCore', function (ok) {
          if (done) return;
          done = true;
          if (ok) takeAdBonus();
        });
        return;
      }
      takeAdBonus();                   // 入口没接广告：本地直接给
    }

    function overBtnRect(i) {
      var f = Math.max(0.82, Math.min(1, H / 607));
      var w = Math.round(300 * f), h = Math.round(80 * f), gap = Math.round(30 * f);
      return {
        x: W / 2 - (w * 2 + gap) / 2 + i * (w + gap),
        y: Math.round(H * 0.845), w: w, h: h
      };
    }
    function overBtnAt(x, y) {
      for (var i = 0; i < 2; i++) {
        var r = overBtnRect(i);
        if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return i;
      }
      return -1;
    }

    /* ------------------------------------------------------------------ *
     * 渲染入口
     * ------------------------------------------------------------------ */
    function render() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      scale = canvas.width / W;
      var sx = 0, sy = 0;
      if (shake > 0.5) {
        sx = rand(-shake, shake);
        sy = rand(-shake, shake);
      }
      ctx.setTransform(scale, 0, 0, scale, sx * scale, (offsetY + sy) * scale);

      renderBackground();

      if (state !== 'ready') {
        /* 战斗世界层：世界坐标临时放大 1/BZ，画布缩小 BZ 并平移相机（-camX, -camY）投影回屏幕 */
        var _rw = W, _rh = H;
        W = _rw / BZ; H = _rh / BZ;
        var WWr = W * MAPK, WHr = H * MAPK;
        // 屏幕径向冲击：世界层绕屏幕中心放大 zp 倍（HUD 不跟着动，只有战场「被震一下」）
        var zp2 = 1 + zoomPunch * 0.055;
        ctx.setTransform(scale * BZ * zp2, 0, 0, scale * BZ * zp2,
          ((sx - camX * BZ) * scale) * zp2 + _rw * 0.5 * scale * (1 - zp2),
          ((offsetY + sy) - camY * BZ) * scale * zp2 + _rh * 0.5 * scale * (1 - zp2));
        renderUltVoid();     // 黑洞在敌我之下，先压一层底
        renderMapBounds(WWr, WHr);   // 地图边界：一圈发光的环形岩壁
        var ea = enemies.active;
        for (var i = 0; i < ea.length; i++) renderEnemy(ea[i]);
        renderPlayer();
        renderSummons();
        renderWings();
        renderPlayerAuras();
        renderBullets();
        renderUltBeam();
        renderUltSweep();
        renderUltMeteors();
        renderUltWaves();
        renderOrbs();
        renderParticles();
        renderMeteors();
        renderSkillFx();
        renderTraitFx();
        renderVignette();
        W = _rw; H = _rh;
        ctx.setTransform(scale, 0, 0, scale, sx * scale, (offsetY + sy) * scale);
        // 擦弹：屏幕边缘过一道青光，躲过去的那一下有反馈
        if (grazeFlash > 0) {
          ctx.strokeStyle = 'rgba(150,255,235,' + (grazeFlash * 0.45) + ')';
          ctx.lineWidth = 22;
          ctx.strokeRect(-11, -11, W + 22, H + 22);
        }
        renderHUD();
        renderSkillBar();
        /* 冲击白边：屏幕径向冲击的同时四边炸开一圈亮边，像被震到了。
           必须画在 renderHUD 之后——HUD 顶部那条压暗渐变会把它吃掉一半，
           所以这里用「四边内渐晕 + 一道亮线」的双层写法，压在 HUD 之上、横幅之下。 */
        if (zoomPunch > 0.02) {
          var zpp = Math.min(1, zoomPunch);
          var zrgb = zoomPunchRGB;
          var eT = ctx.createLinearGradient(0, 0, 0, H * 0.11);
          eT.addColorStop(0, 'rgba(' + zrgb + ',' + (0.55 * zpp).toFixed(3) + ')');
          eT.addColorStop(1, 'rgba(' + zrgb + ',0)');
          ctx.fillStyle = eT; ctx.fillRect(0, 0, W, H * 0.11);
          var eB = ctx.createLinearGradient(0, H, 0, H * 0.89);
          eB.addColorStop(0, 'rgba(' + zrgb + ',' + (0.55 * zpp).toFixed(3) + ')');
          eB.addColorStop(1, 'rgba(' + zrgb + ',0)');
          ctx.fillStyle = eB; ctx.fillRect(0, H * 0.89, W, H * 0.11);
          var eL = ctx.createLinearGradient(0, 0, W * 0.07, 0);
          eL.addColorStop(0, 'rgba(' + zrgb + ',' + (0.50 * zpp).toFixed(3) + ')');
          eL.addColorStop(1, 'rgba(' + zrgb + ',0)');
          ctx.fillStyle = eL; ctx.fillRect(0, 0, W * 0.07, H);
          var eR = ctx.createLinearGradient(W, 0, W * 0.93, 0);
          eR.addColorStop(0, 'rgba(' + zrgb + ',' + (0.50 * zpp).toFixed(3) + ')');
          eR.addColorStop(1, 'rgba(' + zrgb + ',0)');
          ctx.fillStyle = eR; ctx.fillRect(W * 0.93, 0, W * 0.07, H);
          ctx.strokeStyle = 'rgba(' + zrgb + ',' + (0.70 * zpp).toFixed(3) + ')';
          ctx.lineWidth = 14;
          ctx.strokeRect(-7, -7, W + 14, H + 14);
        }
        // 选卡演出：技能色全屏闪光 → 大横幅砸进来 → 该流派的签名特效在旁边炸开
        // 这一层是「我确确实实知道我选了什么」的核心：不是一圈白光，是带名字、带颜色、
        // 带字形、带音效的一次宣告
        if (pickFlashT > 0) {
          var pfk = clamp(pickFlashT / 0.55, 0, 1);
          var pg = ctx.createRadialGradient(W / 2, H * 0.5, 10, W / 2, H * 0.5, W * 0.62);
          pg.addColorStop(0, 'rgba(' + pickFlashRGB + ',' + (0.30 * pfk).toFixed(3) + ')');
          pg.addColorStop(0.45, 'rgba(' + pickFlashRGB + ',' + (0.14 * pfk).toFixed(3) + ')');
          pg.addColorStop(1, 'rgba(' + pickFlashRGB + ',0)');
          ctx.fillStyle = pg;
          ctx.fillRect(0, 0, W, H);
        }
        if (skillToast.t > 0) {
          var life = 2.8;
          var age = life - skillToast.t;
          var inK = clamp(age / 0.26, 0, 1);
          var outK = clamp(skillToast.t / 0.34, 0, 1);
          var ease = 1 - Math.pow(1 - inK, 3);
          // 进场：从左边带着过冲砸进来；退场：整体上浮淡出
          var bandY = H * 0.29 - (1 - ease) * H * 0.08 - (1 - outK) * H * 0.05;
          var bandH = H * 0.135;
          var slide = (1 - ease) * -W * 0.42;
          var st = skillToast.style || null;
          var accent = st ? 'rgba(' + st.col + ',1)' : skillToast.col;
          var accentSoft = st ? 'rgba(' + st.col + ',0.22)' : 'rgba(255,226,150,0.22)';
          ctx.save();
          ctx.globalAlpha = Math.min(1, outK * 1.6);
          ctx.translate(slide, bandY);

          // 横幅底：中间亮、两头透明的横带，压在战斗画面上但不遮住机体
          var bgGrad = ctx.createLinearGradient(0, 0, W, 0);
          bgGrad.addColorStop(0, 'rgba(2,12,18,0)');
          bgGrad.addColorStop(0.16, 'rgba(2,12,18,0.86)');
          bgGrad.addColorStop(0.84, 'rgba(2,12,18,0.86)');
          bgGrad.addColorStop(1, 'rgba(2,12,18,0)');
          ctx.fillStyle = bgGrad;
          ctx.fillRect(0, 0, W, bandH);
          // 上下两道技能色细线
          ctx.fillStyle = accentSoft;
          ctx.fillRect(W * 0.16, 0, W * 0.68, 2);
          ctx.fillRect(W * 0.16, bandH - 2, W * 0.68, 2);
          // 一道从左扫到右的高光（每次选卡都扫一次，眼睛会被这一下拽过去）
          var sweepX = W * 0.16 + W * 0.68 * clamp(age / 0.5, 0, 1);
          var swG = ctx.createLinearGradient(sweepX - 90, 0, sweepX + 90, 0);
          swG.addColorStop(0, 'rgba(' + (st ? st.col : '255,226,150') + ',0)');
          swG.addColorStop(0.5, 'rgba(' + (st ? st.col : '255,226,150') + ',0.16)');
          swG.addColorStop(1, 'rgba(' + (st ? st.col : '255,226,150') + ',0)');
          ctx.fillStyle = swG;
          ctx.fillRect(sweepX - 90, 0, 180, bandH);

          var cy = bandH * 0.5;
          var gx = W * 0.235;
          // 左：字形徽章（每个流派一个几何符号，不看字也认得出）
          if (st) {
            ctx.globalCompositeOperation = 'lighter';
            drawGlow(glowCyan, gx, cy, 62, 0.32);
            ctx.globalCompositeOperation = 'source-over';
            ctx.strokeStyle = accent;
            ctx.fillStyle = accentSoft;
            ctx.lineWidth = 3;
            ctx.beginPath();
            ctx.arc(gx, cy, 34, 0, TAU);
            ctx.fill(); ctx.stroke();
            drawSkillGlyph(st.kind, gx, cy, 22, st.col);
          }
          // 中：名字 + 标签
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          ctx.fillStyle = 'rgba(198,226,235,0.9)';
          ctx.font = 'bold 15px sans-serif';
          ctx.fillText(skillToast.isNew ? '新流派 · 已装配' : '流派提升', gx + 52, cy - 21);
          ctx.shadowColor = accent;
          ctx.shadowBlur = 18;
          ctx.fillStyle = accent;
          ctx.font = 'bold ' + Math.round(bandH * 0.42) + 'px sans-serif';
          ctx.fillText(skillToast.name, gx + 50, cy + 4);
          ctx.shadowBlur = 0;
          // 右：等级刻度（五格，填满 = 满级质变一眼可见）
          var ppx = W * 0.66, ppy = cy;
          for (var lp = 0; lp < MAX_LV; lp++) {
            if (skillToast.lv <= 0) break;
            var on = lp < skillToast.lv;
            ctx.fillStyle = on ? accent : 'rgba(255,255,255,0.14)';
            roundRect(ppx + lp * 30, ppy - 8, 24, 16, 4, on ? accent : 'rgba(255,255,255,0.14)');
            if (on) {
              ctx.fillStyle = 'rgba(4,16,20,0.75)';
              ctx.font = 'bold 11px sans-serif';
              ctx.textAlign = 'center';
              ctx.fillText(String(lp + 1), ppx + lp * 30 + 12, ppy + 1);
              ctx.textAlign = 'left';
            }
          }
          // 等级字与「质变/终极」提示
          ctx.textAlign = 'left';
          ctx.fillStyle = accent;
          ctx.font = 'bold 19px sans-serif';
          var lvTxt = skillToast.lv > 0 ? ('Lv ' + skillToast.lv) : '';
          if (skillToast.lv >= MAX_LV) lvTxt = 'Lv ' + skillToast.lv + ' · 满级';
          else if (skillToast.lv === 3) lvTxt = 'Lv 3 · 形态质变';
          else if (skillToast.lv === 1) lvTxt = 'Lv 1 · 首次点亮';
          if (lvTxt) ctx.fillText(lvTxt, ppx, ppy - 26);
          ctx.restore();
        }
        if (state === 'playing') renderStartHint();
        // 迟滞：全场蒙一层冷色，边缘扫光，让「时间变慢」看得见。
        // 触发的那一下再加一层更亮的白蓝闪，玩家不至于错过这次全场减速
        if (stasisT > 0 || stasisFlash > 0) {
          var sa = Math.min(1, Math.max(stasisT, stasisFlash * 2) / 0.25) * 0.22;
          ctx.fillStyle = 'rgba(120,200,255,' + sa + ')';
          ctx.fillRect(0, 0, W, H);
          if (!stasisGrad) {
            stasisGrad = ctx.createRadialGradient(W / 2, H * 0.55, H * 0.22, W / 2, H * 0.55, H * 0.72);
            stasisGrad.addColorStop(0, 'rgba(120,200,255,0)');
            stasisGrad.addColorStop(1, 'rgba(120,200,255,0.55)');
          }
          ctx.save();
          ctx.globalAlpha = Math.min(1, Math.max(stasisT, stasisFlash) / 0.4) * 0.6;
          ctx.fillStyle = stasisGrad;
          ctx.fillRect(0, 0, W, H);
          ctx.restore();
          if (stasisFlash > 0) {
            ctx.fillStyle = 'rgba(225,248,255,' + (stasisFlash * 0.30) + ')';
            ctx.fillRect(0, 0, W, H);
          }
          ctx.save();
          ctx.globalAlpha = 0.35;
          ctx.strokeStyle = 'rgba(180,235,255,0.9)';
          ctx.lineWidth = 2;
          for (var sl = 0; sl < 5; sl++) {
            var sy = ((time * 130 + sl * H / 5) % H);
            ctx.beginPath();
            ctx.moveTo(0, sy);
            ctx.lineTo(W, sy);
            ctx.stroke();
          }
          ctx.restore();
        }
        /* 连杀 / 伤害飘字按世界坐标记录位置：切回世界变换（含相机）再画 */
        W = _rw / BZ; H = _rh / BZ;
        ctx.setTransform(scale * BZ, 0, 0, scale * BZ,
          (sx - camX * BZ) * scale, ((offsetY + sy) - camY * BZ) * scale);
        renderCombo();
        renderPops();
        W = _rw; H = _rh;
        ctx.setTransform(scale, 0, 0, scale, sx * scale, (offsetY + sy) * scale);

        // 终极技能特效层
        if (ultFx > 0) {
          // 放大的那一瞬间全屏压白，然后迅速褪掉
          ctx.fillStyle = 'rgba(235,215,255,' + (ultFx * ultFx * 0.42) + ')';
          ctx.fillRect(0, 0, W, H);
        }
        if (frenzyT > 0) {
          // 狂潮：屏幕四角压一层暖金，边缘脉动
          var fa = Math.min(1, frenzyT / 1.2) * 0.14;
          ctx.fillStyle = 'rgba(255,170,60,' + fa + ')';
          ctx.fillRect(0, 0, W, H);
          ctx.strokeStyle = 'rgba(255,205,120,' + (0.25 + 0.25 * Math.sin(time * 16)) + ')';
          ctx.lineWidth = 16;
          ctx.strokeRect(-8, -8, W + 16, H + 16);
        }
      } else {
        renderUltVoid();
        renderPlayer();
        renderParticles();
        renderSkillFx();
        renderVignette();
      }

      if (redFlash > 0) {
        ctx.fillStyle = 'rgba(255,60,40,' + (redFlash * 0.5) + ')';
        ctx.fillRect(-200, -200, W + 400, H + 400);
      }

      if (state === 'ready') renderReady();
      if (state === 'over') renderOver();
      if (state === 'levelup') renderLevelUp();
      if (state === 'paused') renderPaused();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    /* ------------------------------------------------------------------ *
     * 输入
     * ------------------------------------------------------------------ */
    function setPointer(x, y, active) {
      // 自动战斗自己按住时 pointer.active 一直为 true，
      // 这里把「自动」和「真人按下」分开算，否则整局都点不动暂停和 AUTO
      var wasActive = pointer.active && !pointer.auto;
      pointer.auto = false;
      // 自动战斗开关：局内右上角（暂停左边）
      if (active !== false && !wasActive && state === 'playing' && inRect(autoBtnRect(), x, y)) {
        autoBattle = !autoBattle;
        if (autoBattle) { autoTX = player.x; autoTY = player.y; autoCool = 0; }
        else { pointer.active = false; }
        sfx('hit', 0.75);
        return;
      }
      // 终极技按钮：按下即释放，而且不把机体拽向右下角
      // （按钮在走位区里，如果照常更新 pointer，手指一按机体就飞过去撞弹了）
      if (active !== false && !wasActive && state === 'playing' && inRect(ultBtnRect(), x, y)) {
        if (ultReady()) { fireUlt(); sfx('hit', 1.0); }
        return;
      }
      // 局内走位：屏幕坐标 → 世界坐标（先除以 BZ，再加上相机偏移；见 update/render 的战斗视野段）
      if (state === 'playing') { pointer.x = x / BZ + camX; pointer.y = y / BZ + camY; }
      else { pointer.x = x; pointer.y = y; }
      pointer.active = active !== false;
      // 局内暂停：只有「按下」落在右上角方块上才触发
      if (state === 'playing' && pointer.active && !wasActive && inRect(pauseRect(), x, y)) {
        setState('paused');
        sfx('hit', 0.8);
        return;
      }
      // 真人在走位区按下：先听他的 1.6 秒，别跟他抢遥控器
      if (state === 'playing' && pointer.active && !wasActive && !inRect(ultBtnRect(), x, y)) {
        autoCool = 1.6;
      }
      if (state === 'paused' && pointer.active) {
        if (!wasActive) {
          var pb = pauseBtnAt(x, y);
          if (pb === 0) { setState('playing'); sfx('wave', 0.7); }
          else if (pb === 1) { begin(); }
          else if (pb === 2) { quitToHome(); }
        }
        return;
      }
      if (state === 'ready' && pointer.active) {
        // 招募结果面板开着时，点哪都只做一件事：关掉它
        if (pullSheet) {
          if (!wasActive) closePullSheet();
          return;
        }
        // 底部五栏优先：任何页都能切页
        var ni = navAt(x, y);
        if (ni >= 0) {
          if (!wasActive) { homeTab = NAV_PAGES[ni]; eqHold = null; eqTip = null; scrapAsk = null; sfx('hit', 0.7); }
          return;
        }

        if (homeTab === 'task') {
          // 分类页签
          for (var tci = 0; tci < TASK_CATS.length; tci++) {
            if (inRect(taskTabRect(tci), x, y)) {
              if (!wasActive) { taskCat = tci; sfx('hit', 0.7); }
              return;
            }
          }
          // 每行的按钮：领取 / 前往 / 已领取
          var tlist = taskList();
          for (var tri = 0; tri < tlist.length; tri++) {
            if (!inRect(taskBtnRect(tri), x, y)) continue;
            var tki = tlist[tri];
            if (taskClaimed(tki)) {
              if (!wasActive) { homeToast = { t: 2.2, gain: 0, txt: '「' + tki.t + '」已经领过了' }; sfx('empty', 0.8); }
            } else if (taskDone(tki)) {
              taskClaim(tki);                 // 领奖本身自带一个 homeToast
            } else {
              if (!wasActive) taskGoTo(tki);   // 直跳对应页面
            }
            return;
          }
          return;
        }

        if (homeTab === 'fight') {
          var cp0 = curPick(), hi0 = pickStageHi();
          // 普通/精英两个页签：精英直接翻到关卡页的精英列表
          for (var fti = 0; fti < 2; fti++) {
            if (inRect(fightTabRect(fti), x, y)) {
              if (!wasActive && fti === 1) { mode = 'stage'; stageTab = 1; homeTab = 'stage'; sfx('hit', 0.8); }
              return;
            }
          }
          if (inRect(stageArrowRect(-1), x, y)) {
            if (!wasActive && mode === 'stage' && cp0 > 1) { pickStage = cp0 - 1; sfx('hit', 0.8); }
            return;
          }
          if (inRect(stageArrowRect(1), x, y)) {
            if (!wasActive && mode === 'stage' && cp0 < hi0) { pickStage = cp0 + 1; sfx('hit', 0.8); }
            return;
          }
          if (inRect(fightEndlessRect(), x, y)) { if (!wasActive) toggleMode(); return; }
          // 福利中心入口
          if (inRect(fightGiftRect(), x, y)) {
            if (!wasActive) { homeTab = 'gift'; sfx('hit', 0.8); }
            return;
          }
          // 主页副本入口：直接翻到副本页，并把第一眼落点放在「最新解锁的那一层」
          if (inRect(fightDungeonRect(), x, y)) {
            if (!wasActive) {
              var dn0 = dgNews();
              mode = 'stage';
              stageTab = 3;
              dungeonPick = { kind: 'eq', tier: Math.max(1, dn0.eqMax) };
              homeTab = 'stage';
              dgMarkSeen();
              sfx('hit', 0.8);
            }
            return;
          }
          if (inRect(fightGoRect(), x, y)) { if (!wasActive) begin(); return; }
          // 点关卡大图 → 跳关卡选择页（和原作点基地一样，顺手的入口）
          if (inRect(stageBigRect(), x, y)) {
            if (!wasActive) { homeTab = 'stage'; sfx('hit', 0.7); }
            return;
          }
          return;
        }

        if (homeTab === 'gift') {
          if (!wasActive) {
            if (inRect(giftDailyBtnRect(), x, y)) {
              if (claimDaily()) {
                homeToast = { t: 2.6, gain: DAILY_CORE, txt: '每日补给　招募券 ×' + DAILY_TICK };
                sfx('killBig', 0.9);
              } else {
                homeToast = { t: 2.0, gain: 0, txt: '今天的每日补给已经领过了' };
                sfx('empty', 0.8);
              }
              return;
            }
            for (var gdi = 0; gdi < NEWBIE.length; gdi++) {
              if (!inRect(giftDayRect(gdi), x, y)) continue;
              var gdn = gdi + 1;
              if (claimNewbie(gdn)) {
                var grw = NEWBIE[gdi];
                homeToast = { t: 2.6, gain: grw.core, txt: '第 ' + gdn + ' 天' + (grw.tick ? '　招募券 ×' + grw.tick : '') + (grw.frag ? '　碎片 +' + grw.frag : '') + (grw.card ? '　体验卡 ×' + grw.card + ' 可领' : '') };
                sfx('killBig', 0.9);
              } else {
                homeToast = { t: 2.0, gain: 0, txt: (meta.ndClaimed && meta.ndClaimed[gdn]) ? ('第 ' + gdn + ' 天已经领了') : ('第 ' + gdn + ' 天还没到') };
                sfx('empty', 0.8);
              }
              return;
            }
            for (var gtk = 0; gtk < 2; gtk++) {
              if (!inRect(giftTrialHalfRect(gtk), x, y)) continue;
              var gtIdx = 5 + gtk;
              if (meta.trialShip >= 0 && trialRemain() > 0) {
                homeToast = { t: 2.2, gain: 0, txt: '正在体验「' + SHIPS[meta.trialShip].name + '」，剩余 ' + fmtTime(trialRemain()) };
                return;
              }
              if (meta.ships.indexOf(gtIdx) >= 0) {
                homeToast = { t: 2.0, gain: 0, txt: SHIPS[gtIdx].name + ' 已经是你的永久舰了' };
                sfx('empty', 0.8);
              } else {
                var rst = startTrial(gtIdx);
                if (rst < 0) {
                  homeToast = { t: 2.2, gain: 0, txt: '还没有体验卡，累计招募满 ' + TRIAL_EVERY + ' 次发一张' };
                  sfx('empty', 0.8);
                } else {
                  homeToast = { t: 2.6, gain: 0, txt: '「' + SHIPS[gtIdx].name + '」体验 2 小时，已换上' };
                  sfx('wave', 1.0);
                }
              }
              return;
            }
          }
          return;
        }

        if (homeTab === 'stage') {
          for (var tbi = 0; tbi < 4; tbi++) {
            if (inRect(stageTabRect(tbi), x, y)) {
              if (!wasActive) {
                if (tbi === 2) { mode = 'endless'; }
                else { mode = 'stage'; stageTab = tbi; }
                if (tbi === 3) dgMarkSeen();      // 进过副本页，主页红点就可以熄了
                sfx('hit', 0.8);
              }
              return;
            }
          }
          // 副本页的格子坐标和主线的网格重叠，必须先判副本再判主线
          if (mode === 'stage' && stageTab === 3) {
            for (var dei = 0; dei < DG_EQ_N; dei++) {
              if (inRect(dgEqCellRect(dei), x, y)) {
                if (!wasActive) {
                  var nq = dei + 1;
                  if (dungeonEqOpen(nq)) { dungeonPick = { kind: 'eq', tier: nq }; sfx('hit', 0.8); }
                  else sfx('empty', 0.9);
                }
                return;
              }
            }
            if (inRect(stageGoRect(), x, y)) {
              if (!wasActive) {
                var dpk = dungeonCur();
                if (!beginDungeon(dpk.kind, dpk.tier)) {
                  eqToast = { t: 1.2, txt: '这一层还没解锁，先把主线打过去', col: 'rgba(255,170,140,0.95)' };
                }
              }
              return;
            }
            return;
          }
          if (mode === 'stage') {
            // 章节奖励：星星够了点「领奖」，把这一章最高一档发下去
            if (stageTab === 0 && inRect(chapClaimRect(), x, y)) {
              if (!wasActive) {
                var cc = chapOfStage(curPick());
                var cr = chapClaim(cc);
                if (cr < 0) {
                  eqToast = { t: 1.4, txt: '第 ' + cc + ' 章还差星星（' + CHAP_TIERS[0].st + ' 星起）', col: 'rgba(255,170,140,0.95)' };
                  sfx('empty', 0.9);
                } else {
                  var crw = CHAP_TIERS[cr];
                  eqToast = {
                    t: 1.8,
                    txt: '第 ' + cc + ' 章 · ' + crw.st + '★ 奖励　◈+' + (crw.core * cc) + '　券+' + crw.tick + (crw.frag ? '　碎片+' + (crw.frag + (cc - 1) * 40) : ''),
                    col: 'rgba(255,232,160,0.98)'
                  };
                }
              }
              return;
            }
            for (var ci = 0; ci < MAX_STAGE; ci++) {
              if (inRect(stageCellRect(ci), x, y)) {
                if (!wasActive) {
                  var no2 = ci + 1;
                  if (no2 <= pickStageHi()) { pickStage = no2; sfx('hit', 0.8); }
                  else sfx('empty', 0.9);
                }
                return;
              }
            }
          }
          if (inRect(stageGoRect(), x, y)) { if (!wasActive) begin(); return; }
          return;
        }

        if (homeTab === 'equip') {
          // 这里只「记一下按在哪儿」，动作等抬手再执行（见 release）：
          // 按住不放就会变成查看详情，不会顺手把钱洗了
          if (!wasActive) {
            var hitE = eqHitAt(x, y);
            if (hitE) eqHold = { kind: hitE.kind, i: hitE.i, t: 0, done: false };
          }
          return;
        }

        if (homeTab === 'tech') {
          var ti = techRowAt(x, y);
          if (ti >= 0) { if (!wasActive) buyTech(ti); return; }
          if (inRect(gearRect(), x, y)) { if (!wasActive) cycleGear(); return; }
          if (inRect(coreRect(), x, y)) { if (!wasActive) cycleCore(); return; }
          if (inRect(codexEntryRect(), x, y)) {
            if (!wasActive) { homeTab = 'codex'; sfx('hit', 0.7); }
            return;
          }
          if (inRect(recycleEntryRect(), x, y)) {
            if (!wasActive) { homeTab = 'recycle'; sfx('hit', 0.7); }
            return;
          }
          return;
        }

        if (homeTab === 'recycle') {
          if (!wasActive) {
            if (inRect(recycleBackRect(), x, y)) { homeTab = 'tech'; sfx('hit', 0.7); return; }
            var rItems = recycleItems();
            for (var rci = 0; rci < rItems.length; rci++) {
              if (!inRect(recycleRowRect(rci), x, y)) continue;
              var rIt = rItems[rci];
              if (rIt.lv <= 0) {
                sfx('empty', 0.85);
                eqToast = { t: 1.3, txt: rIt.name + ' 还没强化过，没什么可退', col: 'rgba(170,200,205,0.9)' };
                return;
              }
              var rGot = recycleDo(rIt);
              sfx('kill', 0.9);
              eqToast = {
                t: 1.5,
                txt: rIt.name + ' 退回 Lv 0　◈ +' + rGot,
                col: 'rgba(255,226,160,0.98)'
              };
              return;
            }
          }
          return;
        }

        if (homeTab === 'codex') {
          if (!wasActive) {
            if (inRect(codexBackRect(), x, y)) { homeTab = 'tech'; sfx('hit', 0.7); return; }
            for (var cti = 0; cti < 4; cti++) {
              if (inRect(codexTabRect(cti), x, y)) { codexTab = cti; sfx('hit', 0.7); return; }
            }
            if (codexTab === 0) {
              var ca = codexAt(x, y);
              if (ca >= 0) { codexSel = ca; sfx('hit', 0.8); return; }
            }
          }
          return;
        }

        if (homeTab === 'ship') {
          // 顺序：装备升级格 > 船只强化按钮 > 整张卡
          for (var qk = 0; qk < EQ_SLOTS.length; qk++) {
            if (inRect(shipEqRect(qk), x, y)) {
              if (!wasActive) {
                var qr2 = upEq(qk);
                if (qr2 === -1) eqToast = { t: 1.2, txt: '核心不够（需要 ◈ ' + eqUpCost(qk) + '）', col: 'rgba(255,150,120,0.95)' };
                else if (qr2 === -2) eqToast = { t: 1.2, txt: EQ_SLOTS[qk].name + ' 已满级', col: 'rgba(255,206,120,0.95)' };
                else if (qr2 === -3) eqToast = { t: 1.2, txt: '这个槽还没装备，去装备页装上', col: 'rgba(255,170,140,0.95)' };
                else eqToast = { t: 1.4, txt: EQ_SLOTS[qk].name + ' 升到 Lv ' + qr2 + '　属性 +' + qr2 * 10 + '%', col: 'rgba(190,255,235,0.98)' };
              }
              return;
            }
          }
          // 飞船页只管切换：点哪张卡就换哪艘（强化在装备页机体面板下面）
          var sIdx = shipCardAt(x, y);
          if (sIdx >= 0) { if (!wasActive) pickShipCard(sIdx); return; }
          // 顶部那排典藏舰：已拥有就能直接换上，没拥有就指路去商店
          var sup = superCardAt(x, y);
          if (sup >= 0) {
            if (!wasActive) {
              if (shipOwned(sup)) pickShipCard(sup);
              else {
                var supLv = shipLvOf(sup);
                if (supLv > 0) {
                  eqToast = { t: 1.8, txt: SHIPS[sup].name + ' 已到期（Lv ' + supLv + ' 保留）· 去福利中心用体验卡重开', col: 'rgba(255,205,150,0.95)' };
                } else {
                  eqToast = { t: 1.5, txt: '去商店用碎片兑换（' + SHIPS[sup].frag + ' 枚）', col: 'rgba(255,215,150,0.95)' };
                }
                sfx('empty', 0.9);
              }
            }
            return;
          }
          return;
        }

        if (homeTab === 'shop') {
          if (!wasActive) {
            if (inRect(pull1Rect(), x, y)) { doPull(1); return; }
            if (inRect(pull10Rect(), x, y)) { doPull(10); return; }
            // 页脚卡片 = 福利中心入口
            if (inRect(shopFootRect(), x, y)) { homeTab = 'gift'; sfx('hit', 0.8); return; }
            var sList2 = superShips();
            for (var ss2 = 0; ss2 < sList2.length; ss2++) {
              if (inRect(superRowRect(ss2), x, y)) { doUnlockSuper(ss2); return; }
            }
          }
          return;
        }
      }
      if (state === 'over' && pointer.active) {
        if (time - overTime > 0.6 && !wasActive) {
          if (inRect(adRect(), x, y)) { requestAd(); return; }
          var ob = overBtnAt(x, y);
          // 副本结算后「再来一次」应该重进同一副本，而不是被拽去打主线下一关
          if (ob === 1) {
            if (dungeon) beginDungeon(dungeon.kind, dungeon.tier);
            else begin();
          } else goHome();     // 回主页（或点空白处）：奖励已经入账，回去花掉
        }
        return;
      }
      if (state === 'levelup') {
        // 升级选卡：只认「按下」的那一下，滑动不当选择
        if (pointer.active && !wasActive && cardLock <= 0 && cardExit <= 0) {
          var idx = cardAt(x, y);
          if (idx >= 0) { chooseCard(cards[idx], idx); }
        }
        return;
      }
    }

    // 桌面端的悬停：只用来高亮卡片和换鼠标指针，不参与开火/走位
    function setHover(x, y) {
      hover.x = x; hover.y = y; hover.on = (x >= 0 && y >= 0);
    }

    // 三张卡的命中区域（同时给渲染和点击用）
    /* 三选一推荐打分：一张卡值不值得点，按「长期成长线」而不是「稀有度名字」算
     *
     * 之前踩过的坑：给通用数值卡统一 30 分、流派卡只有 10 分起步，
     * 结果三张里明明有一张已经投了 2 级的紫卡，推荐却落在「射速 -6%」这种最弱的卡上。
     *
     * 现在的口径：
     *   流派卡 = 底分 46 + 稀有度 9/档 + 已投等级 ×7   （越往后堆越值钱）
     *   通用数值卡 = 34 + 稀有度 5/档              （射速/火力那类只能无限叠的小加成）
     *   机制型通用卡（僚机、弹道）+15              （造炮台、加弹道是结构性的）
     *   融合 120 / 选完即融合 118 / 融合引导 100 / 质变 96 / 练满 92
     */
    function cardScoreOf(ru) {
      var idx = (RAR[ru.rar] || RAR.common).idx;
      if (ru.tag === '融合') return { score: 120, note: '直接拿到融合技' };
      if (ru.tag === '终极') return { score: 92, note: '本局终极大招' };
      if (ru.tag === '终极强化') return { score: 74, note: '终极技再加强' };
      if (ru.overcap) return { score: 60 + (lv[ru.id] || 0) * 3, note: '超载研习 · 伤害继续叠' };
      if (ru.global) {
        var sp = (ru.tag === '僚机' || ru.id === 'g_mult') ? 15 : 0;
        return {
          score: 34 + idx * 5 + sp,
          note: ru.tag === '僚机' ? '僚机火力' : (ru.id === 'g_mult' ? '弹道机制' : '通用数值')
        };
      }
      var curL = lv[ru.id] || 0, nxtL = Math.min(MAX_LV, curL + 1);
      var sc = 46 + idx * 9 + curL * 7;
      var note = curL > 0 ? '已投 ' + curL + ' 级，接着堆' : '开一条新流派';
      {
        for (var rf = 0; rf < FUSIONS.length; rf++) {
          var ff = FUSIONS[rf];
          if (ff.need[0] !== ru.id && ff.need[1] !== ru.id) continue;
          var mateLv = lv[ff.need[0] === ru.id ? ff.need[1] : ff.need[0]] || 0;
          if (mateLv >= 3) {
            if (nxtL >= 3) { sc = 118; note = '选完直接出融合'; }
            else { sc = 100; note = '离融合还差 ' + (3 - nxtL) + ' 级'; }
          }
          break;
        }
      }
      if (nxtL === 3 && sc < 100) { sc = 96; note = '这一级形态质变'; }
      else if (nxtL >= MAX_LV && sc < 92) { sc = 92; note = '练到终极形态'; }
      return { score: sc, note: note };
    }

    function bestCardIndex(list) {
      var bi = -1, bs = -1, notes = [];
      for (var i = 0; i < list.length; i++) {
        var rk = cardScoreOf(list[i]);
        notes[i] = rk.note;
        if (rk.score > bs) { bs = rk.score; bi = i; }
      }
      return { idx: bi, notes: notes, score: bs };
    }

    // 三选一卡片（横屏）：三张横排，卡片变竖版
    function cardRect(i) {
      var gap = 26;
      var cw = Math.floor((W - 88 - gap * 2) / 3);
      var top = H * 0.24;
      var ch = Math.max(250, Math.min(470, H - top - 46));
      var x0 = (W - (cw * 3 + gap * 2)) / 2;
      return { x: x0 + i * (cw + gap), y: top, w: cw, h: ch };
    }
    // 按画布宽度折行（中文按字断行；node 测试桩没有 measureText 时按字宽估算）
    function wrapCtx(txt, font, maxW) {
      ctx.font = font;
      var fs2 = parseFloat(String(font).replace(/[^0-9.]/g, '')) || 20;
      function mw(t) { return ctx.measureText ? ctx.measureText(t).width : t.length * fs2 * 0.96; }
      var out = [], cur = '';
      for (var i = 0; i < txt.length; i++) {
        var c2 = txt.charAt(i);
        if (c2 === '\n') { out.push(cur); cur = ''; continue; }
        if (cur.length && mw(cur + c2) > maxW) { out.push(cur); cur = c2; } else cur += c2;
      }
      if (cur.length || !out.length) out.push(cur);
      return out;
    }
    function cardAt(x, y) {
      for (var i = 0; i < cards.length; i++) {
        var r = cardRect(i);
        if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return i;
      }
      return -1;
    }

    function release() {
      pointer.active = false;
      // 装备页：抬手才结算点击。长按过（已经弹了详情）就不执行，免得看说明看出一笔开销
      if (eqHold) {
        if (!eqHold.done) eqTapAct(eqHold.kind, eqHold.i);
        eqHold = null;
      }
    }

    function resize(w, h) {
      if (canvas.width !== w) { canvas.width = w; }
      if (canvas.height !== h) { canvas.height = h; }
      scale = canvas.width / W;
      if (opts.heightRatio) H = W * (h / w);
      BZ = Math.max(0.40, Math.min(0.52, H / 1250));
      // 大地图：视野/地图尺寸都挂在这两个上，窗口一变（横竖屏切换、浏览器缩放）必须同步
      SCRW = W; SCRH = H;
      camX = clamp(camX, 0, Math.max(0, worldW() - viewW()));
      camY = clamp(camY, 0, Math.max(0, worldH() - viewH()));
    }

    return {
      update: update,
      render: render,
      setPointer: setPointer,
      release: release,
      resize: resize,
      begin: begin,
      getState: function () { return state; },
      getStats: function () {
        return {
          score: score, wave: wave, stage: stage, best: best, lives: player.lives,
          energy: player.energy, enemies: enemies.count(),
          bullets: bullets.active.length, particles: particles.count(),
          boss: bossAlive, level: level, waveTimer: waveTimer, waveKills: waveKills,
          pending: pendingCards,
          combo: combo, graze: graze, orbs: orbs.count(), pops: pops.count(),
          overload: player.overloadT > 0,
          upgrade: { shard: lv.shard, arc: lv.arc, frost: lv.frost, seek: lv.seek, burst: lv.burst }
        };
      },
      // 三选一：给自动化测试用，直接按序号选卡
      getCards: function () {
        return cards.map(function (u) { return { id: u.id, name: u.name, next: lv[u.id] + 1 }; });
      },
      pickCard: function (i) {
        if (state !== 'levelup' || cardExit > 0) return false;
        var u = cards[i];
        if (!u) return false;
        chooseCard(u, i, true);
        return true;
      },
      setHover: setHover,
      // 截图用：把选卡界面的入场动画直接拨到完成状态
      debugSettleLevelUp: function () { if (state === 'levelup') levelupT = 1; },
      // 截图用：直接打开「终极技三选一」
      debugShowUlt: function () {
        level = 9; ultGiven = false; pendingCards = 1;
        openLevelUp();
        levelupT = 1;
      },
      // 截图用：摆出「融合引导」卡面 —— 一条流派已经 3 级、配对那条才 1 级
      debugFuseGuide: function () {
        lv.frost = 3; lv.burst = 1;
        level = 4; pendingCards = 1;
        openLevelUp();
        levelupT = 1;
      },
      // 截图用：强制弹一次三选一，其中一张换成指定融合卡
      debugShowFuseCard: function (id) {
        for (var i = 0; i < FUSIONS.length; i++) {
          if (FUSIONS[i].need) {
            // 顺手把两条线拉到 3 级，卡片下方会显示当前等级
            lv[FUSIONS[i].need[0]] = 3;
            lv[FUSIONS[i].need[1]] = 3;
          }
        }
        level = 12; pendingCards = 1;
        openLevelUp();
        levelupT = 1;
        for (var ci = 0; ci < FUSIONS.length; ci++) {
          if (FUSIONS[ci].id === id && cards.length) {
            cards[0] = FUSIONS[ci];
            break;
          }
        }
      },
      // 截图用：把 Boss 拉到固定位置并手动跑 3 秒弹幕
      debugShowBoss: function () {
        stage = 3; wave = STAGE_WAVES;      // prog 15，进第二档弹幕
        enemies.releaseAll();
        eBullets.releaseAll();
        spawnBoss();
        var b = null, list = enemies.active;
        for (var i = 0; i < list.length; i++) if (list[i].isBoss) b = list[i];
        if (!b) return;
        b.y = 300;
        var dt2 = 1 / 30;
        for (var f = 0; f < 96; f++) {
          b.hp = b.maxHp * 0.5;           // 锁在中档，别掉进更高一档
          updateBoss(b, dt2);
          var eb = eBullets.active;
          for (var q = 0; q < eb.length; q++) {
            eb[q].x += eb[q].vx * dt2; eb[q].y += eb[q].vy * dt2; eb[q].t += dt2;
          }
        }
      },
      // 截图用：直接把结算拨到「通关」态
      debugWin: function () {
        stage = 3;
        level = 21;
        score = 84320;
        // 走真实入账：结算面板上的「共 N」要和余额一致，否则截图和实机是两张皮
        lastCoreGain = 96;
        lastClearBonus = 18;
        meta.cores += 96;
        meta.bestStage = 4;
        pickStage = 4;
        saveMeta();
        lastStageGain = 18;
        // 结算页要能看到「爆出装备」那一行
        lastDrops = [
          { slot: 0, v: 0.88, r: 2 },
          { slot: 3, v: 0.62, r: 1 }
        ];
        lv.shard = 3; lv.arc = 2; lv.frost = 1;
        winFlag = true;
        setState('over');
        overTime = time;
      },
      // 调试/测试用：暴露一帧的世界状态
      getWorld: function () {
        return {
          player: { x: player.x, y: player.y, energy: player.energy, lives: player.lives, invuln: player.invuln, faceA: player.faceA, bank: player.bank },
          enemies: enemies.active.map(function (e) {
            return {
              x: e.x, y: e.y, r: e.r, kind: e.kind, hp: e.hp, isBoss: e.isBoss, phase: e.phase,
              huntMark: e.huntMark || 0, hitCnt: e.hitCnt || 0
            };
          }),
          ebullets: eBullets.active.map(function (e) { return { x: e.x, y: e.y, r: e.r }; }),
          // 测试用：召唤僚机与玩家子弹（验证「开大真的多出几个炮口并且真在开火」）
          summons: summons.active.map(function (s) {
            return { x: s.x, y: s.y, kind: s.kind, t: s.t, ttl: s.ttl };
          }),
          bullets: bullets.active.map(function (b) {
            return { x: b.x, y: b.y, gun: b.gun, dmg: b.dmg };
          })
        };
      },
      // 给本地试玩页/截图用：直接切到某个局外子页
      setHomeTab: function (t) { if (t) homeTab = t; },
      // 调试：战机强化 / 掉落 / 背包（测试与截图用）
      debugShipLv: function (i) { return shipLvOf(i === undefined ? meta.ship : i); },
      debugShipUpCost: function (i) { return shipUpCost(i === undefined ? meta.ship : i); },
      debugUpShip: function (i) { return upShip(i === undefined ? meta.ship : i); },
      debugDrop: function (st) { return rollDrop(st || stage || 1); },
      debugGrantDrop: function (it) { return grantDrop(it); },
      debugBag: function () { return meta.bag.slice(); },
      debugEquipBag: function (k) { return equipFromBag(k); },
      debugCores: function () { return meta.cores; },
      debugTaskInfo: function () {
        var out = [];
        for (var i = 0; i < TASKS.length; i++) {
          var t = TASKS[i];
          out.push({ id: t.id, cat: t.cat, prog: taskProg(t), need: t.need, done: taskDone(t), claimed: taskClaimed(t), unlocked: taskUnlocked(t) });
        }
        return out;
      },
      debugTaskBump: function (k, n) { taskBump(k, n || 1); },
      // 测试 / 截图用：直接记「副本打到第几档」和三档养成等级
      debugDgMark: function (kind, tier) { taskDgMark(kind, tier); },
      debugTaskLevels: function (shipLv, eqLv) {
        if (typeof shipLv === 'number' && meta.shipLv) meta.shipLv[meta.ship] = Math.max(0, Math.min(SHIP_MAX_LV, shipLv));
        if (typeof eqLv === 'number' && meta.eq && meta.eq[0]) meta.eq[0].lv = Math.max(0, Math.min(EQ_MAX_LV, eqLv));
        saveMeta();
      },
      // 截图用：把「已通关最高关」压到指定值，控制主线铺出来几条
      debugSetClearMax: function (n) { meta.clearMax = n | 0; saveMeta(); },
      debugTaskClaimAll: function () {
        var n = 0;
        for (var i = 0; i < TASKS.length; i++) if (taskClaim(TASKS[i])) n++;
        return n;
      },
      // 截图用：只领前 n 条，摆出「已经做完几条、后面压着几张」的中间态
      debugTaskClaimFirst: function (n) {
        var c = 0;
        for (var i = 0; i < TASKS.length && c < (n || 1); i++) if (taskClaim(TASKS[i])) c++;
        return c;
      },
      setTaskCat: function (n) { taskCat = Math.max(0, Math.min(TASK_CATS.length - 1, n | 0)); },
      setStageTab: function (n) { stageTab = Math.max(0, Math.min(3, n | 0)); },   // 截图用：0 普通 / 1 精英 / 2 待用 / 3 副本
      debugTaskDemo: function () {
        taskData().n.shipUp = 1; taskData().n.eqUp = 1;
        taskData().n.pull = 1; taskData().n.dgEq = 2;
        taskData().dgm.eq = 2;
        // 顺手把等级线也推到 Lv3，截图里两档奖励都能看见
        if (meta.shipLv) meta.shipLv[meta.ship] = Math.max(3, meta.shipLv[meta.ship] || 0);
        if (meta.eq && meta.eq[0]) meta.eq[0].lv = Math.max(3, meta.eq[0].lv || 0);
        meta.clearMax = Math.max(meta.clearMax || 0, 16);
        saveMeta();
      },
      debugTaskGo: function (id) {
        for (var i = 0; i < TASKS.length; i++) if (TASKS[i].id === id) { taskGoTo(TASKS[i]); return true; }
        return false;
      },
      debugSetCores: function (n) { meta.cores = n; saveMeta(); },
      // 难度基准用：直接指定要打第几关、把科技/战机等级推到某个档
      debugSetStage: function (n) { meta.bestStage = n; pickStage = n; saveMeta(); },
      debugMaxTech: function () {
        meta.tech = { gun: 5, cd: 5, hull: 2, mag: 5, cap: 5 };
        saveMeta();
      },
      debugSetTech: function (k, v) { meta.tech[k] = v; saveMeta(); },
      // 无尽模式回测用：切模式、直接跳到第 N 波、读当前 Boss 计数
      debugSetMode: function (m) { mode = m; },
      debugSetWave: function (n) { wave = n; },
      debugGetWave: function () { return wave; },
      debugGetEndlessBoss: function () { return endlessBoss; },
      debugVolleyInfo: function () {
        return { gun: shipGun, n: lastVolleyN, dmg: lastVolleyDmg, shard: lv.shard, extra: extraShots };
      },
      debugSetExtraShots: function (n) { extraShots = n; return extraShots; },
      debugKillBossDemo: function () {
        for (var i = enemies.active.length - 1; i >= 0; i--) {
          if (enemies.active[i].isBoss) { killEnemy(enemies.active[i]); return true; }
        }
        return false;
      },
      debugSetShipLv: function (i, n) {
        if (!meta.shipLv) meta.shipLv = blankShipLv();
        meta.shipLv[i] = n;
        saveMeta();
      },
      debugClearBag: function () { meta.bag = []; saveMeta(); },
      debugClearEq: function () { meta.eq = blankEq(); meta.eqLock = blankLocks(); meta.bag = []; saveMeta(); },
      // 截图用：往背包塞几件有代表性的掉落（四种品质各一件）
      debugBagDemo: function () {
        // 不给 lv：这一组是「拿品质去比数值」的演示，带等级会干扰一键最优的判断
        meta.bag = [
          { slot: 0, v: 0.92, r: 3, st: 0, sl: 12, ak: 1 },
          { slot: 2, v: 0.74, r: 2, st: 3, sl: 8, ak: 0 },
          { slot: 5, v: 0.66, r: 1, st: 2, sl: 5, ak: 1 },
          { slot: 3, v: 0.30, r: 0 }
        ];
        saveMeta();
      },
      // 截图用：把分解确认浮层摆出来（点「分解」之后的那一步）
      debugScrapDemo: function () {
        if (!meta.bag.length) {
          meta.bag = [
            { slot: 0, v: 0.80, r: 2, lv: 2, st: 0, sl: 9, ak: 2 },
            { slot: 2, v: 0.60, r: 1, st: 3, sl: 6, ak: 0 }
          ];
        }
        scrapAsk = { i: 0 };
      },
      setCodexTab: function (t) { codexTab = t; },
      debugCodexTab: function () { return codexTab; },
      // 调试：直接把三台僚机挂上，用于截图核对（不参与正式流程）
      debugGiveWings: function () {
        wingLv[0] = 3; wingLv[1] = 3; wingLv[2] = 3;
        wingInit[0] = false; wingInit[1] = false; wingInit[2] = false;
      },
      // 调试：直接激活某个融合技（截图与探针用）
      debugGiveFuse: function (id) {
        for (var i = 0; i < FUSIONS.length; i++) {
          if (FUSIONS[i].id === id) { FUSIONS[i].apply(); return true; }
        }
        return false;
      },
      // 调试：靶场。一排固定不动、超高血量的靶子，专门用来量「这套构筑到底能打多少」
      // （整局模拟会被敌人血量上限和随机刷怪干扰，量不出真实输出差）
      debugArena: function (count, hp, shooters, wide) {
        enemies.releaseAll();
        eBullets.releaseAll();
        bullets.releaseAll();
        var n = count || 5;
        for (var i = 0; i < n; i++) {
          var e = enemies.acquire();
          if (!e) break;
          e.kind = 'shrimp'; e.isBoss = false;
          if (wide) {
            // 散开摆：模拟真实战场里敌人铺满一屏，扇形弹才有用武之地
            var col = i % 4, row = Math.floor(i / 4);
            e.x = player.x - 330 + col * 220;
            e.y = player.y - 260 - row * 170;
          } else if (n > 5) {
            // 超过 5 只时原来那列（-240 - i*130）会顶出可判定视野，被 damageEnemy 的视野判定吃掉
            // （set_fx_test 的连杀 8 只就只算到 1 只）。注意 API 调用时 W/H 还是设计尺寸、
            // 可判定带只有 camY..camY+1.1H 那么高，所以 >5 的场次改成贴视野上方排两列
            var colsA = 2, rowsA = Math.ceil(n / colsA);
            var colI = i % colsA, rowI = Math.floor(i / colsA);
            var bandTop = camY + 70, bandBot = player.y - 140;
            var gapA = rowsA > 1 ? (bandBot - bandTop) / (rowsA - 1) : 0;
            e.x = player.x - 160 + colI * 180;
            e.y = bandTop + rowI * gapA;
          } else {
            e.x = player.x;                        // 竖向排成一列：前面那只挡着后面，才量得出穿透
            e.y = player.y - 240 - i * 130;
          }
          e.r = 28;
          e.hp = e.maxHp = hp || 99999;
          e.vx = 0; e.vy = 0;
          e.t = 0; e.seed = i; e.flash = 0;
          e.weak = ''; e.resist = '';          // 靶子不带抗性，量的是纯输出
          e.spawnProt = 0;
          e.fireT = 999;
        }
        // 需要敌方子弹时（熔核、时间锁这类要「吞弹/命中」的机制），在上方放两只固定的管虫当炮台
        if (shooters) {
          for (var si2 = 0; si2 < 2; si2++) {
            var te = enemies.acquire();
            if (!te) break;
            te.kind = 'tube'; te.isBoss = false;
            te.x = player.x + (si2 === 0 ? -150 : 150);
            te.y = player.y - 400;
            te.r = 40; te.hp = te.maxHp = hp || 99999;
            te.vx = 0; te.vy = 0;
            te.fireT = 0.6; te.t = 0; te.seed = si2; te.flash = 0;
            te.weak = ''; te.resist = '';
            te.spawnProt = 0;
          }
        }
        waveTimer = 999; spawnTimer = 999;    // 别再刷新怪，靶场里只有靶子
      },
      debugSetShip: function (i) { meta.ship = i; meta.ships = [0,1,2,3,4]; },
      // 截图用：八艘全解锁，直接换着看典藏舰的实战表现
      debugUnlockAllShips: function () {
        meta.ships = [0,1,2,3,4,5,6,7];
        if (meta.ship == null || meta.ship === undefined) meta.ship = 4;
      },
      /* ---- 典藏舰强度回归（工具用）---- */
      debugUltState: function () {
        var s = shipNow();
        return {
          mul: ultDmgMul, needMul: ultNeedMul, nova: s.novaMul || 0,
          sum: s.sumMul || 1, cd: shipCdOf(), type: ultType
        };
      },
      // 在 update 之外触发大招时，也要按战斗视口算（见下面 fireUlt 内部的 viewH 用法）
      debugFireUlt: function () { fireUlt(); },
      debugUltDemo: function (el) {
        // 截图用：直接把大招放出来，指定元素附着（frost / flame / arc / none）
        // 也可以写成 hunt / lure / maw / rift，强制切到对应大招形态再看特效
        if (el === 'frost') { lv.frost = 3; lv.flame = 0; lv.arc = 0; }
        else if (el === 'flame') { lv.flame = 3; lv.frost = 0; lv.arc = 0; }
        else if (el === 'arc') { lv.arc = 3; lv.flame = 0; lv.frost = 0; }
        else if (el === 'hunt') { ultType = 1; }
        else if (el === 'lure') { ultType = 2; }
        else if (el === 'maw') { ultType = 3; }
        else if (el === 'rift') { ultType = 4; }
        else if (el === 'star') { ultType = 5; }
        else if (el === 'wave') { ultType = 6; }
        else if (el === 'void') { ultType = 7; }
        fireUlt();
        return { ultType: ultType, beamT: ultBeamT, meteors: ultMeteors.length, waves: ultWaves.length, voidT: ultVoidT };
      },
      debugShipTraitFire: function () {
        if (shipTrait === 't_star' || shipTrait === 't_void') starAbsorb();
        if (shipTrait === 't_wave' || shipTrait === 't_void') tideRing();
        return shipTrait;
      },
      // 测试/数值复盘用：飞船价目与解锁门槛
      debugShips: function () {
        var out = [];
        for (var si = 0; si < SHIPS.length; si++) {
          out.push({
            name: SHIPS[si].name, cost: SHIPS[si].cost, req: SHIPS[si].req || 0,
            owned: meta.ships.indexOf(si) >= 0
          });
        }
        return out;
      },
      // 截图用：把装备页摆成「有锁定 + 有洗练结果待裁决」的状态
      debugEqInfo: function () {
        return {
          eq: JSON.parse(JSON.stringify(meta.eq)), pend: eqPending.slice(),
          lock: meta.eqLock.slice(), cores: meta.cores,
          bag: JSON.parse(JSON.stringify(meta.bag)), bonus: eqSetBonus()
        };
      },
      debugEqLock: function (i) { toggleEqLock(i); },
      debugEqReveroll: null,
      debugEqLv: function (i) { return eqLvOf(i); },
      debugEqVal: function (stat) { return eqVal(stat); },
      debugEqUpCost: function (i) { return eqUpCost(i); },
      debugUpEq: function (i) { return upEq(i); },
      debugSetEqLv: function (i, lv) {
        if (meta.eq[i]) { meta.eq[i].lv = lv; saveMeta(); }
      },
      debugEqReroll: function (i) { return rerollEq(i); },
      debugEqAccept: function (i) { acceptEq(i); },
      debugEqKeep: function (i) { keepEq(i); },
      // 截图用：强制弹一次「本局获得」横幅
      debugToast: function () {
        skillToast = { t: 2.0, name: '电弧穿刺', lv: 3, col: 'rgba(180,225,255,0.95)' };
      },
      debugEqDemo: function () {
        meta.cores = Math.max(meta.cores, 999);
        meta.eq[0] = { v: rqDemoV(1, 0.55), r: 1, lv: 3 };
        meta.eq[2] = { v: rqDemoV(3, 0.35), r: 3, lv: 6 };
        meta.eq[5] = { v: rqDemoV(2, 0.30), r: 2, lv: 1 };
        meta.eqLock[5] = 1;         // 锁住一个史诗，展示已锁定
        eqPending[0] = { v: rqDemoV(1, 0.92), r: 1 };   // 炮口是稀有的，洗出来的也还是稀有（只是更贴近上限）
        saveMeta();
      },
      // 截图用：全身 6 件同一品质，把「套装共鸣」打出来
      debugEqSet: function (rar) {
        var r2 = (rar === undefined ? 2 : rar);
        r2 = r2 < 0 ? 0 : (r2 > EQ_RAR.length - 1 ? EQ_RAR.length - 1 : r2);
        // 一半深潜、一半疾风：两套都正好 3 件，截图能同时看到两条套装
        for (var i = 0; i < 6; i++) meta.eq[i] = { v: rqDemoV(r2, 0.15 + i * 0.12), r: r2, lv: 4, st: i % 2 === 0 ? 0 : 3, sl: 6 + i };
        meta.bag = [];
        saveMeta();
      },
      // 六件全给同一套：直接看到 6/6 的质变档长什么样
      debugEqSetOne: function (id, rar) {
        var r3 = (rar === undefined ? 4 : rar);
        r3 = r3 < 0 ? 0 : (r3 > EQ_RAR.length - 1 ? EQ_RAR.length - 1 : r3);
        for (var i2 = 0; i2 < 6; i2++) meta.eq[i2] = { v: rqDemoV(r3, 0.15 + i2 * 0.14), r: r3, lv: 4, st: id, sl: 8 + i2 };
        meta.bag = [];
        saveMeta();
      },
      // 只穿 n 件主套（其余给下一套），专门看 3 / 5 件这两档
      debugEqSetN: function (id, n) {
        var other = (id + 1) % 4;
        var rTop = EQ_RAR.length - 1;
        for (var i3 = 0; i3 < 6; i3++) {
          meta.eq[i3] = i3 < n
            ? { v: rqDemoV(rTop, 0.45 + i3 * 0.08), r: rTop, lv: 4, st: id, sl: 8 + i3 }
            : { v: rqDemoV(2, 0.45), r: 2, lv: 2, st: other, sl: 3 + i3 };
        }
        meta.bag = [];
        saveMeta();
      },
      debugSetBonus: function () { return eqSetBonus(); },
      debugAffix: function () { return eqAffixSum(); },
      debugGiveCores: function (n) { meta.cores = n; saveMeta(); },
      // 截图用：直接摆出长按详情（kind = 'slot' | 'bag'）
      debugEqTip: function (kind, i) { eqTip = { kind: kind || 'slot', i: i || 0, t: 999 }; },
      debugGoTab: function (t) { homeTab = t; },
      debugGetTab: function () { return homeTab; },
      debugGo: function () { begin(); },          // 测试用：等价于点「出击 / 开始游戏」
      debugBZ: function () { return BZ; },        // 战斗视野缩放：屏幕坐标 = 世界坐标 × BZ（测试换算用）
      // 相机左上角（世界坐标）+ 视野尺寸：测试判断「在不在屏幕里」要用它，而不是 0..W
      debugCam: function () { return { x: camX, y: camY, vw: viewW(), vh: viewH(), ww: worldW(), wh: worldH(), playerX: player.x, playerY: player.y }; },
      // 探针：直接看刷怪点在视野四边的分布（排查「四边合围」用）
      debugEdgeProbe: function (n) {
        var out = { left: 0, right: 0, top: 0, bottom: 0, inside: 0, samples: [] };
        for (var i = 0; i < (n || 60); i++) {
          var p = edgePos(70);
          if (p.x < camX) out.left++; else if (p.x > camX + viewW()) out.right++;
          else if (p.y < camY) out.top++; else if (p.y > camY + viewH()) out.bottom++;
          else out.inside++;
          if (i < 6) out.samples.push(Math.round(p.x) + ',' + Math.round(p.y));
        }
        out.cam = { x: Math.round(camX), y: Math.round(camY), vw: Math.round(viewW()), vh: Math.round(viewH()) };
        return out;
      },
      debugTaskRowBtn: function (i) { var r = taskBtnRect(i); return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; },
      debugGetState: function () { return state; },
      // 小游戏入口冒烟用：看设计高度与顶部安全区有没有正确传进来
      debugGetLayout: function () { return { W: W, H: H, offsetY: offsetY, canvasW: canvas.width, canvasH: canvas.height }; },
      // 调试/测试：不进局也能切到主页面（render 只画当前 state 对应的那一屏）
      debugEnableHome: function () { state = 'ready'; },
      goHome: goHome,
      debugEqRects: function () {
        return { slot0: equipSlotRect(0), bag0: eqBagRect(0), lock0: eqLockRect(0), up0: eqUpRect(0) };
      },
      debugHoldState: function () {
        return {
          hold: eqHold ? { kind: eqHold.kind, i: eqHold.i, t: eqHold.t, done: eqHold.done } : null,
          tip: eqTip ? { kind: eqTip.kind, i: eqTip.i, t: eqTip.t } : null
        };
      },
      debugAffixOf: function (i) { return eqAf(i, meta.eq[i]); },
      // 测试用：直接指定某个部位穿什么（含特性位 / 副本强化）
      debugForceEq: function (i, e) {
        meta.eq[i] = { v: e.v, r: e.r, lv: e.lv || 0, ak: e.ak === undefined ? null : e.ak,
          st: e.st === undefined ? -1 : e.st, sl: e.sl || 1,
          q: e.q || 1, dn: e.dn || 0 };
        saveMeta();
      },
      /* ---- 副本（装备副本）---- */
      debugDungeonOpen: function (kind, tier) { return dungeonEqOpen(tier); },
      debugHpMul: function () { return hpMul(); },
      debugStageWin: function (n) {
        meta.bestStage = Math.max(1, Math.min(MAX_STAGE, n + 1));
        meta.clearMax = Math.max(meta.clearMax || 0, Math.max(1, Math.min(MAX_STAGE, n)));
        saveMeta();
      },
      debugDungeonPick: function (kind, tier) { dungeonPick = { kind: 'eq', tier: tier }; },
      /* ---- 星级 / 章节 / 退回（回归测试用）---- */
      debugStarTh: function (n) { return { s2: star2Score(n), s3: star3Score(n) }; },
      debugStarsFor: function (n, sc) { return starsFor(n, sc); },
      debugStars: function (n) { return stageStars(n); },
      debugSetStars: function (n, s) {
        if (!meta.stars) meta.stars = {};
        meta.stars[n] = Math.max(0, Math.min(3, s)); saveMeta();
      },
      // 截图用：直接摆一张「三星通关」的结算页
      debugOverDemo: function (n, sc) {
        n = Math.max(1, n || 1);
        meta.bestStage = Math.max(meta.bestStage || 1, Math.min(MAX_STAGE, n + 1));
        meta.clearMax = Math.max(meta.clearMax || 0, n);
        meta.first = meta.first || {};
        meta.first[n] = 0;
        stage = n; score = sc || 76000; winFlag = true; mode = 'stage'; dungeon = null;
        var prevDemo = stageStars(n);
        lastStars = starsFor(n, score);
        if (!meta.stars) meta.stars = {};
        lastNewStar = lastStars > prevDemo;
        meta.stars[n] = Math.max(prevDemo, lastStars);
        lastFirstBonus = 0;
        lastCoreGain = 180; lastDrops = []; lastDungeonNote = '';
        setState('over');
      },
      debugFirst: function (n) { return !!(meta.first && meta.first[n]); },
      debugChapState: function (c) {
        return {
          stars: chapStars(c), max: chapMaxStars(c),
          tier: chapNextTier(c),
          claimed: [1, 2, 3].map(function (t) { return chapClaimed(c, t); })
        };
      },
      debugChapClaim: function (c) {
        var before = { cores: meta.cores, frag: meta.frag, tick: meta.gachaTick || 0 };
        var tier = chapClaim(c);
        return {
          tier: tier, dCores: meta.cores - before.cores,
          dFrag: (meta.frag || 0) - (before.frag || 0),
          dTick: (meta.gachaTick || 0) - before.tick
        };
      },
      debugRecycleList: function () { return recycleItems(); },
      debugRecycleDo: function (kind, id) {
        var list = recycleItems(), hit = null;
        for (var i = 0; i < list.length; i++) {
          if (list[i].kind === kind && list[i].id === id) hit = list[i];
        }
        if (!hit) return { ok: false, got: -1 };
        var before = meta.cores, got = recycleDo(hit);
        return { ok: got >= 0, got: got, dCores: meta.cores - before };
      },
      debugDungeonCur: function () { return dungeonCur(); },
      debugEnterDungeon: function (kind, tier) { return beginDungeon(kind, tier); },
      debugDungeonState: function () {
        return {
          dungeon: dungeon ? { kind: dungeon.kind, tier: dungeon.tier } : null,
          note: lastDungeonNote, drops: lastDrops.length,
          stage: stage, state: state, win: winFlag
        };
      },
      debugRollDungeon: function (tier) { return rollDungeonDrop(tier || 5); },
      debugRollDrop: function (t) { return rollDrop(t || 5); },
      debugGiveDrop: function (it) { return grantDrop(it); },
      debugBag: function () { return JSON.parse(JSON.stringify(meta.bag)); },
      debugMetaEq: function () { return JSON.parse(JSON.stringify(meta.eq)); },
      debugStageClear: function () { stageClear(); },
      debugBestStage: function () { return meta.bestStage || 1; },
      debugEqStrength: function (i, e) { return eqOne(i, e); },
      debugDungeonUi: function () {
        return { eqCells: dgEqCellRect(0), tab: stageTab, go: stageGoRect() };
      },
      // 截图/验收用：直接翻到副本页并选中某一层（顺手把那一关标成已通，好看 unlocked 态）
      debugOpenDungeonPage: function (kind, tier, noUnlock) {
        var need = dgEqTierNo(tier);
        if (!noUnlock && !stageCleared(need)) {
          meta.bestStage = Math.max(meta.bestStage || 1, Math.min(MAX_STAGE, need + 1));
          meta.clearMax = Math.max(meta.clearMax || 0, Math.min(MAX_STAGE, need));
          saveMeta();
        }
        homeTab = 'stage'; stageTab = 3;
        dungeonPick = { kind: 'eq', tier: tier };
        state = 'ready';
        return dungeonEqOpen(tier);
      },
      // 截图用：全身换成「副本强化件」，看装备页的 ◆ 标记与长按详情里的来源说明
      debugDungeonEqDemo: function () {
        meta.bag = [];
        for (var dq = 0; dq < 6; dq++) {
          meta.eq[dq] = eqCopy({
            v: 0.72 + dq * 0.03, r: 2, lv: 3, ak: dq % 2,
            st: dq < 3 ? 0 : 1, sl: 9, q: DUNGEON_MUL, dn: 9
          });
        }
        saveMeta();
        homeTab = 'equip';
        state = 'ready';
      },
      // 战斗参数快照：验证装备特性到底有没有真的进到局里
      debugCombatParams: function () {
        return {
          pierce: pierceNum, extra: extraShots, dmg: gDmg, fire: gFire,
          guardMax: guardMax, energy: player.energy,
          ultNeed: ultNeedMul, ultDur: ultDurMul,
          lifeMax: lifeMax, lives: player.lives
        };
      },
      debugClearEq: function () { meta.eq = blankEq(); meta.bag = []; meta.eqLock = blankLocks(); saveMeta(); },
      debugBestDress: function () { return bestDress(); },
      debugScrap: function (k) { return scrapBag(k); },
      // 分解链路：点到「分解」只挂起，确认后才真的拆
      debugEqHit: function (x, y) { return eqHitAt(x, y); },
      debugEqTap: function (kind, i) { return eqTapAct(kind, i); },
      debugScrapAsk: function () { return scrapAsk ? { i: scrapAsk.i } : null; },
      debugScrapRects: function () { return { box: scrapBoxRect(), yes: scrapYesRect(), no: scrapNoRect() }; },
      debugGetGun: function () { return shipGun; },
      // 机体特性：测试与截图用
      debugTrait: function () {
        return {
          id: shipTrait, tideT: tideT, tideMul: tideMul,
          mawKill: mawKill, mawMul: mawMul,
          rifts: rifts.map(function (r) { return { x: r.x, y: r.y, r: r.r, t: r.t }; }),
          lamp: lampAbsorb
        };
      },
      debugSpawnRift: function () { spawnRift(); },
      // 截图用：直接把某一只 Boss 摆进场（n = 0..4）
      debugBoss: function (n) {
        skillToast = null;
        for (var lz = 0; lz < 40 && state === 'levelup'; lz++) pickCard(0);
        var bp = BOSSES[n || 0];
        var e = enemies.acquire();
        e.kind = 'boss'; e.isBoss = true; e.bossType = n || 0; e.bossName = bp.name;
        e.bossY = bp.y || 336;
        e.x = W / 2; e.y = e.bossY; e.r = bp.r;
        e.maxHp = e.hp = 4200;
        e.weak = 'phys'; e.resist = 'frost';
        e.spiralA = 0; e.burstT = 1.2; e.chargeT = 0; e.aimT = 0.9;
        e.clawT = 0.6; e.beamT = 2.0; e.side = 1; e.pulseT = 1.6;
        e.turretA = 0; e.spikeT = 1.8; e.spin = 0;
        e.phase = 0; e.phaseT = 0; e.t = 0; e.flash = 0;
        bossAlive = true;
        return bp.name;
      },
      // 截图用：把场上 Boss 的血压到某个比例（看第二/三档弹幕）
      debugBossHp: function (frac) {
        var bs = enemies.active;
        for (var i = 0; i < bs.length; i++) {
          if (bs[i].isBoss) bs[i].hp = Math.max(1, bs[i].maxHp * (frac || 0.2));
        }
        return 1;
      },
      // 截图用：临时给很多命，长时间跑弹幕也不会结算
      debugSetLives: function (n) { player.lives = n; lifeMax = Math.max(lifeMax || 0, n); return player.lives; },
      // 截图用：Boss 不老死（子弹打不掉血），用来连续看第三档弹幕
      debugBossLock: function (frac) {
        var bs = enemies.active;
        for (var j = 0; j < bs.length; j++) {
          if (bs[j].isBoss) { bs[j].godBoss = true; bs[j].hp = Math.max(1, bs[j].maxHp * (frac || 0.2)); }
        }
        return 1;
      },
      // 截图用：六种怪各摆一只在屏幕里，看美术差异
      debugMix: function () {
        var j = spawnJelly(W * 0.17, H * 0.13, false);
        var s2 = spawnShrimp(); if (s2) { s2.x = W * 0.46; s2.y = H * 0.19; s2.vx = 14; s2.vy = 8; }
        var t2 = spawnTube(); if (t2) { t2.x = W * 0.83; t2.y = H * 0.14; }
        var r2 = spawnRay(); if (r2) { r2.x = W * 0.28; r2.y = H * 0.33; r2.vx = 8; r2.vy = 6; }
        var c2 = spawnCrab(); if (c2) { c2.x = W * 0.62; c2.y = H * 0.37; c2.vx = 6; }
        var u2 = spawnUrchin(); if (u2) { u2.x = W * 0.86; u2.y = H * 0.31; u2.vy = 6; }
        return enemies.count();
      },
      debugUltInfo: function () {
        return {
          type: ultType, name: ULT[ultType] ? ULT[ultType].name : '',
          beamT: ultBeamT, meteors: ultMeteors.length, waves: ultWaves.length,
          voidT: ultVoidT, boom: ultVoidBoom, summons: summons.count(),
          meteorYs: ultMeteors.map(function (m) { return [Math.round(m.x), Math.round(m.y), Math.round(m.ty), m.main ? 1 : 0]; })
        };
      },
      // 截图用：立刻放大招（看看召唤出来的僚机长什么样）
      debugUlt: function () { ultCharge = ULT_NEED * ultNeedMul; fireUlt(); },
      // 测试用：直接把充能推满 / 读当前状态，验证「满了不自己放、点按钮才放」
      debugSetUltCharge: function (n) { ultCharge = n; },
      debugUltCharge: function () { return ultCharge; },
      debugUltReady: function () { return ultReady(); },
      debugUltFx: function () { return ultFx; },
      // 三选一当场是哪三张、推荐哪张（自动战斗审计用）
      debugLevelCards: function () {
        var arr = [];
        for (var i = 0; i < cards.length; i++) {
          var rk = cardScoreOf(cards[i]);
          arr.push({ name: cards[i].name || '', id: cards[i].id || '', tag: cards[i].tag || '', score: rk.score });
        }
        return { list: arr, best: bestCardIndex(cards).idx, lastPick: lastPickName };
      },
      // 推荐打分的自测入口：传一批卡描述，返回每张的分与理由
      debugSetLv: function (id, n) { lv[id] = n; },
      debugBestCard: function () {
        var r = bestCardIndex(cards);
        return {
          idx: r.idx, notes: r.notes,
          names: cards.map(function (u) { return u.name; })
        };
      },
      // 截图 / 验收用：固定摆出「紫色已投卡 + 紫色机制卡 + 普通射速」这一幕
      // mode 1 = 紫卡还没到质变（应推荐紫卡），mode 2 = 紫卡选完就质变（应推荐质变）
      debugCardsDemo: function (mode) {
        lv.shard = mode === 2 ? 2 : 1;
        lv.devour = mode === 2 ? 1 : 0;
        level = 7; pendingCards = 1;
        openLevelUp();
        var want = ['shard', 'devour', 'g_rate'], arr = [];
        for (var w = 0; w < want.length; w++) {
          var got = null;
          for (var u = 0; u < UPGRADES.length; u++) if (UPGRADES[u].id === want[w]) got = UPGRADES[u];
          for (var g = 0; g < GLOBAL_CARDS.length; g++) if (GLOBAL_CARDS[g].id === want[w]) got = GLOBAL_CARDS[g];
          if (got) arr.push(got);
        }
        if (arr.length === 3) cards = arr;
        levelupT = 1;
      },
      debugCardScore: function (defs) {
        var out = [];
        for (var di = 0; di < defs.length; di++) {
          var d = defs[di];
          var r = cardScoreOf(d);
          out.push({ id: d.id, score: r.score, note: r.note });
        }
        return out;
      },
      debugSummons: function () {
        summons.releaseAll();
        if (ultType === 0) { for (var i0 = 0; i0 < 3; i0++) spawnSummon(0, -Math.PI / 2 + i0 * TAU / 3, 118, 9); }
        else if (ultType === 1) { spawnSummon(1, -Math.PI / 2 - 0.6, 130, 9); spawnSummon(1, -Math.PI / 2 + 0.6, 130, 9); }
        else if (ultType === 3) { var s3 = spawnSummon(3, -Math.PI / 2, 168, 10); s3.x = player.x; s3.y = player.y - 168; }
        else if (ultType === 4) { for (var i4 = 0; i4 < 4; i4++) spawnSummon(4, i4 * TAU / 4 + 0.4, 150, 12); }
        else if (ultType === 2) { lureT = 16; }
        return summons.count();
      },
      debugHurt: function () { hurtPlayer(); },
      debugHit: function (i, dmg) {
        var list = enemies.active, e = list[i];
        // 池里的死槽要等 update 才被换删：打死一只后同一个下标还是那只 _active=false 的尸体，
        // 连打同一格就会原地空挥（set_fx_test 的连杀 8 只只算到 1 只）。这里退化成「第一只活着的」。
        if (e && !e._active) {
          e = null;
          for (var k2 = 0; k2 < list.length; k2++) { if (list[k2] && list[k2]._active) { e = list[k2]; break; } }
        }
        if (e && e._active) damageEnemy(e, dmg === undefined ? 1 : dmg, e.x, e.y, false, 'phys');
      },
      debugGetFused: function () { return fused; },
      debugGetDamage: function () { return dmgTotal; },
      debugGetKills: function () { return killsTotal; },
      // 调试：直接把某条流派设到指定等级（验证融合门槛用）
      debugSetLine: function (id, n) { lv[id] = n; },
      // 调试：直接跑一次卡池，看三选一里有什么（验证融合卡会不会出现）
      debugRollCards: function () { return rollCards(); },
      // 调试：把 12 条流派全点到 3 级，专门截技能特效（不参与正式流程）
      debugMaxLines: function () {
        for (var i = 0; i < UPGRADES.length; i++) lv[UPGRADES[i].id] = 3;
      },
      // 调试：单独放一次「选卡演出」，用于逐条截图验收横幅/闪光/签名爆发
      debugSkillBanner: function (id, lvl) {
        var st = skillStyle(id);
        if (!st) return false;
        lv[id] = lvl || 1;
        skillToast = {
          t: 2.8, name: id === 'shard' ? '裂浪' : (st.short + ''),
          lv: lv[id], col: 'rgba(' + st.col + ',1)', style: st, isNew: (lvl || 1) === 1
        };
        pickFlashT = 0.55;
        pickFlashRGB = st.col;
        skillSignature(id, st);
        if ((lvl || 1) === 3 || (lvl || 1) >= 5) {
          skillMilestone(id, st, (lvl || 1) >= 5 ? 5 : 3);
          if ((lvl || 1) >= 5) { pickFlashT = 1.3; shockPunch(1, st.col); }
          else shockPunch(0.78, st.col);
        }
        return true;
      },
      // 调试：手动触发一次镜头冲击脉冲 +（可选）子弹时间，截图验收用
      debugShock: function (amt, slow) {
        shockPunch(amt || 0.8);
        if (slow) { slowT = Math.max(slowT, slow); slowAmt = 0.4; }
        return true;
      },
      // 调试：读当前特效层的数量，供无头探针统计
      debugFxCounters: function () {
        var frz = 0, ea = enemies.active;
        for (var i = 0; i < ea.length; i++) if (ea[i].frzT > 0) frz++;
        return { bolts: bolts.length, sparks: sparks.length, walls: fireWalls.length, frz: frz };
      },
      // 调试：人为补一批电弧与火花，专供静止截图拍到瞬态特效
      debugFxShow: function () {
        var ea = enemies.active;
        for (var i = 0; i < ea.length && i < 7; i++) {
          addBolt(player.x, player.y - 60, ea[i].x, ea[i].y, 'rgba(185,170,255,', 4.2, 26);
          skillSpark(ea[i].x, ea[i].y, 6, 'rgba(196,182,255,', 240, 4.5, 0.9, 0);
        }
        skillSpark(player.x, player.y - 260, 14, 'rgba(255,150,70,', 190, 5, 1.0, -60);
        skillSpark(player.x, player.y - 120, 14, 'rgba(255,226,150,', 300, 5.5, 1.0, 0);
      },
      W: W, H: H,
      /* --- 套装机制专项调试：给测试脚本一个能直接读、直接推的入口 --- */
      debugSetFx: function () {
        return {
          deep: setFx.deep, iron: setFx.iron, thunder: setFx.thunder, wind: setFx.wind,
          kill: setKillCnt, ironSave: setIronSave,
          windT: setWindT, windCd: setWindCd,
          ultT: setUltT, arcT: setArcT,
          overloadT: player.overloadT,
          lives: player.lives, guard: guard, guardMax: guardMax
        };
      },
      debugGiveSet: function (id, n) {
        if (id === 0) setFx.deep = n;
        else if (id === 1) { setFx.iron = n; setIronSave = n >= 6 ? 2 : 0; }
        else if (id === 2) setFx.thunder = n;
        else if (id === 3) setFx.wind = n;
      },
      debugSetRip: function (i, t) { var e = enemies.active[i]; if (e) e.ripT = t; },
      debugRipCount: function () {
        var c = 0, ea = enemies.active;
        for (var i = 0; i < ea.length; i++) if (ea[i].ripT > 0) c++;
        return c;
      },
      debugSetGuard: function (v) { guard = v; },
      debugSetWind: function (t, cd) { setWindT = t; setWindCd = cd === undefined ? setWindCd : cd; },
      debugLeak: function (i) { var e = enemies.active[i]; if (e) leakEnemy(e); },
      debugStep: function (dt) { update(dt === undefined ? 1 / 60 : dt); },
      debugFreezeExp: function (v) { expFrozen = v !== false; },
      debugFireOnce: function () { fireVolley(); return bullets.count(); },
      debugBullets: function () { return bullets.count(); },
      debugEnemyHp: function (i) {
        var e = enemies.active[i];
        return e ? { hp: e.hp, maxHp: e.maxHp, ripT: e.ripT || 0, isBoss: !!e.isBoss } : null;
      },
      debugEnemyCount: function () { return enemies.count(); },
      debugWinFlag: function () { return !!winFlag; },
      debugLeakCnt: function () { return leakCnt; },
      /* --- 星海招募 / 典藏舰 --- */
      debugGacha: function () {
        return { tick: meta.gachaTick || 0, frag: meta.frag || 0, pity: meta.pity || 0, daily: meta.dailyDay || '' };
      },
      debugSetGacha: function (o) {
        o = o || {};
        if (o.tick !== undefined) meta.gachaTick = Math.max(0, o.tick | 0);
        if (o.frag !== undefined) meta.frag = Math.max(0, o.frag | 0);
        if (o.pity !== undefined) meta.pity = clamp(o.pity | 0, 0, PITY_EVERY - 1);
        if (o.daily !== undefined) meta.dailyDay = o.daily;
        saveMeta();
      },
      debugPull: function (n) { return pullMany(n === undefined ? 1 : n); },
      /* ---- 福利系统（每日 / 七天 / 体验卡）回归 ---- */
      debugGift: function () {
        return {
          dailyReady: dailyReady(), dailyClaim: meta.dailyClaim || '',
          dayNo: newbieDayNo(), joined: meta.joined || '',
          ndClaimed: meta.ndClaimed || {}, newbieLeft: newbieLeft(),
          pullTotal: meta.pullTotal || 0, trialCard: meta.trialCard || 0,
          trialShip: meta.trialShip, trialEnd: meta.trialEnd,
          trialRemain: trialRemain(), nextIn: trialNextIn(),
          owned5: shipOwned(5), owned6: shipOwned(6), ship: meta.ship,
          cores: meta.cores, tick: meta.gachaTick || 0, frag: meta.frag || 0
        };
      },
      debugClaimDaily: function () { return claimDaily(); },
      debugSetDailyClaim: function (k) { meta.dailyClaim = k || ''; saveMeta(); },
      debugSetCores: function (n) { meta.cores = Math.max(0, n | 0); saveMeta(); },
      debugClaimNewbie: function (n) { return claimNewbie(n); },
      debugStartTrial: function (i) { return startTrial(i); },
      debugTrialCheck: function () { return trialCheck(); },
      debugExpireTrial: function () { meta.trialEnd = Date.now() - 1000; saveMeta(); return trialCheck(); },
      debugSetJoined: function (k) { meta.joined = k; saveMeta(); },
      debugSetPullTotal: function (n) { meta.pullTotal = Math.max(0, n | 0); saveMeta(); },
      debugSetTrialCard: function (n) { meta.trialCard = Math.max(0, n | 0); saveMeta(); },
      debugUnlock: function (idx) { return unlockSuper(idx); },
      debugSuperList: function () {
        return superShips().map(function (i) {
          return { idx: i, name: SHIPS[i].name, tag: SHIPS[i].tag, frag: SHIPS[i].frag, owned: meta.ships.indexOf(i) >= 0 };
        });
      },
      // 强度口径：面板伤害 × 射速，跟 ship_bench 用的是同一套算法
      debugShipPower: function (i) {
        var s = SHIPS[i];
        return s ? +(s.dmg * s.rate).toFixed(3) : 0;
      },
      debugCombatPower: function (i) { return shipPowerOf(i === undefined ? meta.ship : i); },
      debugPowerToast: function () { return { t: powerToast.t, txt: powerToast.txt }; },
      debugShipCount: function () { return SHIPS.length; },
      debugOpenShop: function () { homeTab = 'shop'; state = 'ready'; },
      debugShopRects: function () {
        return { pull1: pull1Rect(), pull10: pull10Rect(), rows: superShips().map(function (_, k) { return superRowRect(k); }) };
      },
      debugShipRects: function () {
        return {
          super: superShips().map(function (_, k) { return superCardRect(k); }),
          cards: [0, 1, 2, 3, 4].map(function (i) { return shipCardRect(i); })
        };
      },
      debugShipHit: function (x, y) { return shipCardAt(x, y); },
      debugSuperHit: function (x, y) { return superCardAt(x, y); },
      debugDoPull: function (n) { doPull(n === undefined ? 1 : n); },
      debugDoUnlock: function (k) { doUnlockSuper(k); },
      debugEqToast: function () { return eqToast ? eqToast.txt : null; },
      // 招募结果面板：测试用，读当前摊开的每一抽
      debugPullDemo: function (n) {
        meta.gachaTick = Math.max(meta.gachaTick || 0, n + 10);
        homeTab = 'shop';
        doPull(n === 10 ? 10 : 1);
        // 截图 / 试看：直接摊到「全部翻开」的那一帧，不等逐张动画
        if (pullSheet) pullSheet.t = 0.8;
      },
      debugPullSheet: function () {
        if (!pullSheet) return null;
        return {
          n: pullSheet.list.length,
          t: pullSheet.t,
          frag: pullSheet.list.reduce(function (a, b) { return a + (b.frag || 0); }, 0),
          cores: pullSheet.list.reduce(function (a, b) { return a + (b.cores || 0); }, 0),
          cards: pullSheet.list.reduce(function (a, b) { return a + (b.card ? 1 : 0); }, 0)
        };
      },
      debugTap: function (x, y) { setPointer(x, y, true); release(); },
      debugRender: function () { render(); },
      // 位图是否就绪：play.html 的黑幕要等这个 true 再撤，否则第一帧会露代码几何
      debugArtState: function () {
        var b = bgArt(), s = SHIP_ART[meta.ship];
        return { bgOk: !!(b && b.ok && b.el), shipOk: !!(s && s.ok && s.el) };
      },
      debugShipUpBar: function () { return shipUpBarRect(); },
      debugEnemyPoison: function (i) {
        var e = enemies.active[i];
        return e ? { stacks: e.poisonStacks || 0, t: e.poisonT || 0, dps: e.poisonDps || 0 } : null;
      },
      debugPopCount: function () { return pops.count(); },
      // 测试用：清场，只留下接着摆上去的靶子。
      // 「同一时刻大招伤害」这种口径必须两边面对同样的靶子，不然强船清得快、留的怪少，反而显得弱
      debugClearEnemies: function () {
        var cea = enemies.active.slice();
        for (var ci = cea.length - 1; ci >= 0; ci--) enemies.release(cea[ci]);
        return cea.length;
      },
      // 测试用：摆一只高血量的「毒罐子」，方便验证挂毒 / 持续伤害 / 毒死扩散
      debugSpawnDummy: function (hp, x, y) {
        var e = spawnTube();
        if (!e) return -1;
        // 默认点跟着相机走：大地图下 W/H 是设计尺寸，写死 W*0.5 会落到视野外，
        // 而 damageEnemy 有视野判定，靶子会「打不动」（毒/灼烧/连杀类测试全红过）
        e.x = x === undefined ? camX + viewW() * 0.5 : x;
        e.y = y === undefined ? camY + viewH() * 0.28 : y;
        e.hp = e.maxHp = hp || 100;
        e.spawnProt = 0;          // 测试用的靶子不当场保护，不然打不动
        return enemies.active.indexOf(e);
      },
      // 割草肉鸽回归用：按种类在指定位置摆一只怪（spawnProt=0）
      debugSpawnMob: function (kind, x, y) {
        var e = null;
        if (kind === 'jelly') e = spawnJelly(x === undefined ? W / 2 : x, y === undefined ? -60 : y, false);
        else if (kind === 'shrimp') e = spawnShrimp();
        else if (kind === 'tube') e = spawnTube();
        else if (kind === 'ray') e = spawnRay();
        else if (kind === 'crab') e = spawnCrab();
        else if (kind === 'urchin') e = spawnUrchin();
        if (!e) return -1;
        if (kind !== 'jelly') {
          if (x !== undefined) e.x = x;
          if (y !== undefined) e.y = y;
        }
        e.spawnProt = 0;
        return enemies.active.indexOf(e);
      },
      // 割草肉鸽回归用：立刻弹一次三选一（测试卡池 / 选卡路径用）
      debugForceCards: function () { pendingCards += 1; openLevelUp(); return cards.length; },
      // 截图用：摆几只不同层数的中毒怪，看腐蚀特效到底长什么样
      debugVenomDemo: function () {
        lv.venom = 3;
        var vs = [];
        var j1 = spawnJelly(W * 0.20, H * 0.18, false); if (j1) vs.push(j1);
        var j2 = spawnJelly(W * 0.50, H * 0.14, false); if (j2) vs.push(j2);
        var j3 = spawnJelly(W * 0.80, H * 0.20, false); if (j3) vs.push(j3);
        var s4 = spawnShrimp(); if (s4) { s4.x = W * 0.30; s4.y = H * 0.33; vs.push(s4); }
        var t5 = spawnTube(); if (t5) { t5.x = W * 0.66; t5.y = H * 0.30; vs.push(t5); }
        for (var vi = 0; vi < vs.length; vi++) {
          vs[vi].poisonStacks = 1 + vi;
          vs[vi].poisonT = 6;
          vs[vi].poisonDps = 1.8;
          vs[vi].hp = vs[vi].maxHp = 60;
          skillSpark(vs[vi].x, vs[vi].y, 4, 'rgba(160,240,120,', 150, 4.4, 0.6, 60);
        }
        skillSpark(player.x, player.y, 9, 'rgba(170,240,110,', 110, 6, 1.0, -40);
        ring(player.x, player.y, 130, 2);
        return vs.length;
      },
      debugShipLv: function (i) { return shipLvOf(i === undefined ? meta.ship : i); },
      // —— 技能特效审计用：把「这条流派现在到底长什么样」暴露成可断言的数据 ——
      debugOrbitCount: function (n) { return orbitBladeCount(n === undefined ? lv.orbit : n); },
      debugLaserBeams: function () { return lv.laser >= 5 ? 3 : (lv.laser >= 4 ? 2 : (lv.laser > 0 ? 1 : 0)); },
      debugStasisState: function () { return { t: stasisT, flash: stasisFlash, cd: stasisCd }; },
      debugEnemyState: function (i) {
        var e = enemies.active[i];
        if (!e) return null;
        return {
          burn: e.burnT || 0, burnDps: e.burnDps || 0,
          slow: e.slowT || 0, slowF: e.slowF || 0,
          frz: e.frzT || 0,
          stacks: e.poisonStacks || 0, poison: e.poisonT || 0
        };
      },
      debugGravityPull: function () { return gravityPull; },
      debugEnemyPos: function (i) {
        var e = enemies.active[i];
        return e ? { x: e.x, y: e.y, r: e.r, hp: e.hp } : null;
      },
      debugBulletCount: function () { return bullets.active.length; },
      debugBulletHoming: function () {
        var ba = bullets.active, mx = 0;
        for (var i = 0; i < ba.length; i++) mx = Math.max(mx, ba[i].homing || 0);
        return mx;
      },
      debugEBulletCount: function () { return eBullets.active.length; },
      debugEnergy: function () { return player.energy; },
      debugLaserFx: function () { return laserFx; },
      // 自动战斗（测试用）：开关、当前决策、自动选过哪张卡
      debugAuto: function (on) {
        autoBattle = on !== false;
        if (autoBattle) { autoTX = player.x; autoTY = player.y; autoCool = 0; }
        else { pointer.auto = false; pointer.active = false; player.tx = player.x; player.ty = player.y; }   // 交还控制权：别让机体再滑向最后一个自动目标点
        return autoBattle;
      },
      debugAutoState: function () {
        return {
          on: autoBattle, why: autoWhy, tx: autoTX, ty: autoTY,
          cool: autoCool, pickT: autoPickT, px: player.x, py: player.y,
          cards: cards.length, state: state
        };
      },
      // 当前屏幕上各类特效元素的数量（技能审计用）
      debugFxCounts: function () {
        return {
          bolts: bolts.length, sparks: sparks.length,
          rings: rings.active.length, particles: particles.active.length,
          fireWalls: fireWalls.length, pops: pops.active.length
        };
      },
      // 截图 / 审计用：把某条流派点到指定等级，并摆一屏「已经吃到这个技能」的现场
      // id 传 null 时只摆五只同位置的怪（当对照组用）
      debugSkillDemo: function (id, n, noLv) {
        var lvv = n || 3;
        if (id && !noLv) lv[id] = lvv;
        // 大地图下 W/H 是设计尺寸、不是视野：摆怪要按当前相机换算，否则 5 只怪落在画面外，
        // 命中会被视野判定吃掉（skill_fx_audit 的电弧/光爆两条断言就是这么红的）
        var dvw = viewW(), dvh = viewH();
        var pts = [[camX + dvw * 0.20, camY + dvh * 0.16], [camX + dvw * 0.50, camY + dvh * 0.12], [camX + dvw * 0.80, camY + dvh * 0.18],
          [camX + dvw * 0.30, camY + dvh * 0.30], [camX + dvw * 0.68, camY + dvh * 0.28]];
        var es = [];
        for (var di = 0; di < pts.length; di++) {
          var dj = spawnJelly(pts[di][0], pts[di][1], false);
          if (!dj) continue;
          dj.hp = dj.maxHp = 60;
          dj.spawnProt = 0;
          es.push(dj);
        }
        for (var si = 0; si < es.length; si++) {
          var de = es[si];
          if (id === 'flame') { de.burnT = 3; de.burnDps = 2.6; }
          if (id === 'frost') { de.slowT = 2; de.slowF = lvv >= 3 ? 0.55 : 0.45; if (lvv >= 5) de.frzT = 1.0; }
          if (id === 'venom') { de.poisonStacks = Math.min(5, 1 + si); de.poisonT = 6; de.poisonDps = 1.8; }
        }
        if (id === 'devour') {
          for (var bi = 0; bi < 8; bi++) {
            var ba = bi * TAU / 8;
            bossBullet(player.x + Math.cos(ba) * (60 + bi * 4), player.y + Math.sin(ba) * (70 + bi * 4),
              ba, 60, 12, 0);
          }
        }
        if (id === 'stasis') {
          stasisT = 1.2; stasisFlash = 1;
          ring(player.x, player.y, 260, 3);
          ring(player.x, player.y, 180, 3);
          popText(player.x, player.y - 150, '时间迟滞', 0, 34);
        }
        if (id === 'gravity') {
          gravityPull = lvv >= 2 ? 260 : 200;
          for (var gi4 = 0; gi4 < es.length; gi4++) {
            var ga = gi4 * TAU / es.length;
            es[gi4].x = player.x + Math.cos(ga) * gravityPull * 0.55;
            es[gi4].y = player.y - 60 + Math.sin(ga) * gravityPull * 0.55;
            es[gi4].vy = 0;     // 关掉自漂，才测得出「是被引力拉过去的」
          }
        }
        skillSpark(player.x, player.y, 6, 'rgba(200,240,255,', 200, 5.4, 0.9, 0);
        var idxs = [];
        for (var ii = 0; ii < es.length; ii++) idxs.push(enemies.active.indexOf(es[ii]));
        return idxs;
      }
    };
  }

  return { createGame: createGame, W: W, CFG: CFG };
});
