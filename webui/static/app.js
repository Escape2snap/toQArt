(() => {
  'use strict';

  const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
  const MAX_CONTENT_BYTES = 4000; // keep in sync with MAX_CONTENT_BYTES in src/main.rs
  const THEME_KEY = 'toqart-theme';
  const THEME_VALUES = ['auto', 'light', 'dark'];
  const TAB_KEYS = ['original', 'threshold', 'result'];
  const MAX_ASPECT = 100000;

  const $ = (id) => document.getElementById(id);
  const els = {
    dropzone: $('dropzone'),
    dropEmpty: $('drop-empty'),
    fileInput: $('file-input'),
    fileCard: $('file-card'),
    fileThumb: $('file-thumb'),
    fileName: $('file-name'),
    fileMeta: $('file-meta'),
    fileRemove: $('file-remove'),
    uploadHint: $('upload-hint'),
    content: $('content'),
    contentCount: $('content-count'),
    configForm: $('config-form'),
    qrVersion: $('qr_version'),
    scale: $('scale'),
    xAspect: $('x_aspect'),
    yAspect: $('y_aspect'),
    padL: $('pad_l'),
    padR: $('pad_r'),
    threshold: $('threshold'),
    thresholdVal: $('threshold-value'),
    colorThreshold: $('color_threshold'),
    colorThresholdVal: $('color-threshold-value'),
    tint: $('tint_brightness'),
    tintVal: $('tint-value'),
    colorThresholdGroup: $('color-threshold-group'),
    tintGroup: $('tint-group'),
    pattern: $('use_pattern'),
    modeRadios: Array.from(document.querySelectorAll('input[name="mode"]')),
    fitAspect: $('fit-aspect'),
    geometryBox: $('geometry-box'),
    geoQr: $('geo-qr'),
    geoImage: $('geo-image'),
    geoOutput: $('geo-output'),
    geoError: $('geo-error'),
    tabs: {
      original: { btn: $('tab-original'), pane: $('pane-original') },
      threshold: { btn: $('tab-threshold'), pane: $('pane-threshold') },
      result: { btn: $('tab-result'), pane: $('pane-result') },
    },
    tablist: document.querySelector('.preview-tabs'),
    stage: $('stage'),
    previewPanel: $('preview-panel'),
    previewImg: $('preview-img'),
    thresholdCanvas: $('threshold-canvas'),
    resultImg: $('result-img'),
    previewEmpty: $('preview-empty'),
    previewMeta: $('preview-meta'),
    previewCaption: $('preview-caption'),
    previewCaptionText: $('preview-caption-text'),
    previewFacts: $('preview-facts'),
    previewLoading: $('preview-loading'),
    generateBtn: $('generate-btn'),
    generateLabel: $('generate-label'),
    generateSpinner: $('generate-spinner'),
    downloadBtn: $('download-btn'),
    copyBtn: $('copy-btn'),
    resultMeta: $('result-meta'),
    resultDim: $('result-dim'),
    resultBytes: $('result-bytes'),
    resultTime: $('result-time'),
    status: $('status'),
    errorBox: $('error-msg'),
    errorText: $('error-text'),
    toast: $('toast'),
  };

  const state = {
    file: null,
    image: null,
    previewUrl: null,
    resultBlob: null,
    resultUrl: null,
    resultFilename: '',
    resultStale: false,
    busy: false,
    theme: 'auto',
    activeTab: null,
  };

  const ctx = els.thresholdCanvas.getContext('2d', { willReadFrequently: true });
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  let toastTimer = null;
  let thresholdFrame = 0;
  let dragDepth = 0;

  // ── Helpers ──
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  function intValue(el, fallback) {
    const value = Number.parseInt(el.value, 10);
    return Number.isFinite(value) ? value : fallback;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function gcd(a, b) {
    while (b) {
      const t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  function defaultFilename() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return 'toqart_' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
      '_' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '.png';
  }

  function parseFilename(disposition) {
    if (!disposition) return '';
    const star = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (star) {
      try { return decodeURIComponent(star[1]); } catch (err) { /* ignore */ }
    }
    const plain = disposition.match(/filename="?([^";]+)"?/i);
    return plain ? plain[1].trim() : '';
  }

  function selectedMode() {
    const checked = els.modeRadios.find((radio) => radio.checked);
    return checked ? checked.value : 'none';
  }

  // ── Theme ──
  function storedTheme() {
    try {
      const value = localStorage.getItem(THEME_KEY);
      return THEME_VALUES.includes(value) ? value : 'auto';
    } catch (err) {
      return 'auto';
    }
  }

  function resolvedTheme(pref) {
    if (pref === 'auto') return darkQuery.matches ? 'dark' : 'light';
    return pref;
  }

  function applyTheme(pref, persist) {
    const value = THEME_VALUES.includes(pref) ? pref : 'auto';
    state.theme = value;
    document.documentElement.setAttribute('data-theme', resolvedTheme(value));
    if (persist !== false) {
      try { localStorage.setItem(THEME_KEY, value); } catch (err) { /* ignore */ }
    }
    document.querySelectorAll('.theme-btn').forEach((button) => {
      const active = button.dataset.themeValue === value;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  // ── Feedback ──
  function setStatus(text, kind) {
    els.status.textContent = text || '';
    els.status.className = 'status' + (kind ? ' is-' + kind : '');
  }

  function showError(message, focus) {
    els.errorText.textContent = message;
    els.errorBox.hidden = false;
    if (focus) {
      try { els.errorBox.focus({ preventScroll: false }); } catch (err) { els.errorBox.focus(); }
    }
  }

  function hideError() {
    els.errorBox.hidden = true;
    els.errorText.textContent = '';
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
  }

  // ── Tabs & preview ──
  function setTab(name) {
    if (!name && state.image) name = 'original';
    if (name) {
      const tab = els.tabs[name];
      if (!tab || tab.btn.disabled) return;
    }
    state.activeTab = name;
    TAB_KEYS.forEach((key) => {
      const tab = els.tabs[key];
      const active = key === name;
      tab.btn.setAttribute('aria-selected', String(active));
      tab.btn.tabIndex = active ? 0 : -1;
      tab.pane.hidden = !active;
    });
    els.previewEmpty.hidden = !!state.image;
    els.previewCaption.hidden = !state.image;
    updatePreviewCaption();
    updatePreviewMeta();
    if (name === 'threshold') scheduleThresholdRender();
    if (name === 'result') requestAnimationFrame(fitResultImage);
  }

  function fitResultImage() {
    if (!state.resultBlob || state.activeTab !== 'result') return;
    const img = els.resultImg;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;
    const pane = els.tabs.result.pane;
    const rect = pane.getBoundingClientRect();
    const style = window.getComputedStyle(pane);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const availableW = Math.max(80, rect.width - padX);
    const availableH = Math.max(80, rect.height - padY);
    const scale = Math.min(availableW / w, availableH / h, 4);
    img.style.width = Math.round(w * scale) + 'px';
    img.style.height = Math.round(h * scale) + 'px';
    img.classList.toggle('is-upscaled', scale > 1.05);
  }

  function updateTabs() {
    const hasImage = !!state.image;
    els.tabs.original.btn.disabled = !hasImage;
    els.tabs.threshold.btn.disabled = !hasImage;
    els.tabs.result.btn.disabled = !state.resultBlob;
    if (state.activeTab) {
      const tab = els.tabs[state.activeTab];
      if (tab && tab.btn.disabled) setTab(hasImage ? 'original' : null);
    }
  }

  function updatePreviewMeta() {
    let text = '等待图片';
    if (state.busy) text = '生成中';
    else if (state.resultBlob && state.resultStale) text = '待更新';
    else if (state.resultBlob) text = '已生成';
    else if (state.image) text = '已选择';
    els.previewMeta.textContent = text;
  }

  function updatePreviewCaption() {
    if (!state.image) return;
    if (state.activeTab === 'threshold') {
      els.previewCaptionText.textContent = '阈值预览';
      els.previewFacts.textContent = '阈值 ' + els.threshold.value;
    } else if (state.activeTab === 'result' && state.resultBlob) {
      els.previewCaptionText.textContent = '生成结果';
      const w = els.resultImg.naturalWidth;
      const h = els.resultImg.naturalHeight;
      els.previewFacts.textContent = w && h ? w + ' × ' + h + ' px' : '';
    } else {
      els.previewCaptionText.textContent = '原图预览';
      els.previewFacts.textContent = state.image.naturalWidth + ' × ' + state.image.naturalHeight + ' px';
    }
  }

  // ── Threshold preview ──
  function scheduleThresholdRender() {
    if (thresholdFrame) return;
    thresholdFrame = requestAnimationFrame(() => {
      thresholdFrame = 0;
      renderThreshold();
    });
  }

  function renderThreshold() {
    if (!state.image) return;
    const threshold = clamp(intValue(els.threshold, 127), 0, 255);
    const invert = selectedMode() === 'invert';
    const img = state.image;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return;

    const maxSide = 720;
    const ratio = Math.min(1, maxSide / Math.max(w, h));
    const pw = Math.max(1, Math.round(w * ratio));
    const ph = Math.max(1, Math.round(h * ratio));

    els.thresholdCanvas.width = pw;
    els.thresholdCanvas.height = ph;
    ctx.clearRect(0, 0, pw, ph);
    ctx.drawImage(img, 0, 0, pw, ph);

    const frame = ctx.getImageData(0, 0, pw, ph);
    const data = frame.data;
    for (let i = 0; i < data.length; i += 4) {
      let gray = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (invert) gray = 255 - gray;
      const value = gray < threshold ? 0 : 255;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
      data[i + 3] = 255;
    }
    ctx.putImageData(frame, 0, 0);
    els.thresholdCanvas.setAttribute('aria-label', '阈值预览，阈值 ' + threshold);
  }

  // ── Form state ──
  function updateContentCount() {
    const bytes = new TextEncoder().encode(els.content.value).length;
    els.contentCount.textContent = bytes + ' / ' + MAX_CONTENT_BYTES;
    els.contentCount.classList.toggle('is-warn', bytes > MAX_CONTENT_BYTES);
    return bytes;
  }

  function normalizeVersion() {
    let value = Number.parseInt(els.qrVersion.value, 10);
    if (!Number.isFinite(value)) value = 11;
    value = clamp(value, 1, 39);
    if (value % 2 === 0) value += 1;
    if (String(value) !== els.qrVersion.value) els.qrVersion.value = String(value);
    return value;
  }

  function syncChips() {
    document.querySelectorAll('.chip[data-target]').forEach((chip) => {
      const target = $(chip.dataset.target);
      const active = target && target.value.trim() !== '' && Number(target.value) === Number(chip.dataset.value);
      chip.classList.toggle('is-active', !!active);
      chip.setAttribute('aria-pressed', String(!!active));
    });
  }

  function syncRange(input, output) {
    const min = Number(input.min);
    const max = Number(input.max);
    const value = Number(input.value);
    const percent = max > min ? ((value - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', percent + '%');
    if (output) output.textContent = String(input.value);
  }

  function updateGeometry() {
    let version = intValue(els.qrVersion, 11);
    if (version >= 1 && version <= 39 && version % 2 === 0) version += 1;
    const scale = intValue(els.scale, 4);
    const x = intValue(els.xAspect, 1);
    const y = intValue(els.yAspect, 1);
    const padL = intValue(els.padL, 0);
    const padR = intValue(els.padR, 0);
    const qrWidth = version * 4 + 17;
    const padSum = padL + padR;
    const imgWidth = qrWidth - padSum;
    const imgHeightRaw = imgWidth > 0 && x > 0 ? Math.floor((imgWidth * y) / x) : 0;
    const imgHeight = imgHeightRaw > 0 ? (imgHeightRaw | 1) : 0;

    let message = '';
    if (version < 1 || version > 39) {
      message = 'QR 版本需在 1–39 之间。';
    } else if (scale < 1 || scale > 24) {
      message = '放大倍率需在 1–24 之间。';
    } else if (x < 1 || x > MAX_ASPECT || y < 1 || y > MAX_ASPECT) {
      message = 'X / Y 比例需在 1–100000 之间。';
    } else if (padL < 0 || padL > 100 || padR < 0 || padR > 100) {
      message = '左右填充需在 0–100 之间。';
    } else if (padSum >= qrWidth) {
      message = '左右填充之和需小于二维码宽度。';
    } else if (imgHeightRaw < 1) {
      message = '当前比例使图像高度小于 1。';
    } else if (imgHeightRaw > qrWidth) {
      message = '当前比例使图像高度超过二维码宽度。';
    }

    els.geoQr.textContent = qrWidth > 0 ? qrWidth + ' 模块' : '—';
    els.geoImage.textContent = imgWidth > 0 && imgHeight > 0 ? imgWidth + ' × ' + imgHeight + ' 模块' : '—';
    const output = (qrWidth + 4) * scale;
    els.geoOutput.textContent = qrWidth > 0 && scale > 0 ? output + ' × ' + output + ' px' : '—';
    els.geometryBox.classList.toggle('is-error', !!message);
    els.geoError.hidden = !message;
    els.geoError.textContent = message;

    return {
      valid: !message,
      message: message,
      qrWidth: qrWidth,
      imgWidth: imgWidth,
      imgHeight: imgHeight,
      output: output,
    };
  }

  function updateModeGroups() {
    const mode = selectedMode();
    els.colorThresholdGroup.hidden = mode !== 'color';
    els.tintGroup.hidden = mode !== 'tint';
  }

  function touchParams() {
    hideError();
    markStale();
  }

  function markStale() {
    if (!state.resultBlob || state.busy || state.resultStale) return;
    state.resultStale = true;
    els.tabs.result.btn.classList.add('is-stale');
    updatePreviewMeta();
    setStatus('参数已修改，请重新生成。', 'warn');
  }

  function updateGenerateState() {
    els.generateBtn.disabled = state.busy || !state.file;
    els.generateLabel.textContent = state.busy ? '生成中…' : (state.resultBlob ? '重新生成' : '生成二维码');
    els.generateSpinner.hidden = !state.busy;
    els.generateBtn.setAttribute('aria-busy', String(state.busy));
  }

  function setBusy(busy) {
    state.busy = busy;
    els.previewLoading.hidden = !busy;
    els.stage.classList.toggle('is-loading', busy);
    els.dropzone.classList.toggle('is-busy', busy);
    els.previewPanel.setAttribute('aria-busy', String(busy));
    updateGenerateState();
    updatePreviewMeta();
  }

  // ── Upload ──
  function revokePreview() {
    if (state.previewUrl) {
      URL.revokeObjectURL(state.previewUrl);
      state.previewUrl = null;
    }
  }

  function handleFile(file) {
    if (!file || state.busy) return;
    hideError();
    if (!file.type || !file.type.startsWith('image/')) {
      showError('请选择图片文件。');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      showError('图片不能超过 10 MB。');
      return;
    }

    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) {
        URL.revokeObjectURL(url);
        showError('无法读取这张图片，请换一张试试。');
        return;
      }
      const oldPreview = state.previewUrl;
      state.file = file;
      state.image = img;
      state.previewUrl = url;
      els.previewImg.src = url;
      els.previewImg.alt = file.name + ' 预览';
      els.fileThumb.src = url;
      els.fileThumb.alt = file.name + ' 缩略图';
      els.fileThumb.hidden = false;
      els.fileName.textContent = file.name;
      els.fileMeta.textContent = img.naturalWidth + ' × ' + img.naturalHeight + ' · ' + formatBytes(file.size);
      els.dropEmpty.hidden = true;
      els.fileCard.hidden = false;
      els.dropzone.classList.add('has-file');
      els.uploadHint.textContent = '已选择';
      els.fileInput.value = '';
      if (oldPreview) URL.revokeObjectURL(oldPreview);
      clearResult();
      setAspectFromImage(img.naturalWidth, img.naturalHeight);
      updateGeometry();
      scheduleThresholdRender();
      updateTabs();
      setTab('original');
      updateGenerateState();
      updatePreviewMeta();
      setStatus('');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      showError('无法读取这张图片，请换一张试试。');
    };
    img.src = url;
  }

  function removeFile() {
    if (state.busy) return;
    els.previewImg.removeAttribute('src');
    els.fileThumb.removeAttribute('src');
    revokePreview();
    state.file = null;
    state.image = null;
    els.fileThumb.hidden = true;
    els.fileCard.hidden = true;
    els.dropEmpty.hidden = false;
    els.dropzone.classList.remove('has-file');
    els.uploadHint.textContent = '未选择';
    els.fileInput.value = '';
    els.fileName.textContent = '';
    els.fileMeta.textContent = '';
    els.thresholdCanvas.width = 1;
    els.thresholdCanvas.height = 1;
    clearResult();
    updateTabs();
    setTab(null);
    updateGenerateState();
    updatePreviewMeta();
    hideError();
    setStatus('');
  }

  function setAspectFromImage(w, h) {
    if (!w || !h) return;
    const divisor = gcd(w, h);
    let x = w / divisor;
    let y = h / divisor;
    if (x > MAX_ASPECT || y > MAX_ASPECT) {
      const factor = Math.max(x, y) / MAX_ASPECT;
      x = Math.max(1, Math.round(x / factor));
      y = Math.max(1, Math.round(y / factor));
    }
    els.xAspect.value = String(x);
    els.yAspect.value = String(y);
  }

  // ── Result ──
  function revokeResult() {
    if (state.resultUrl) {
      URL.revokeObjectURL(state.resultUrl);
      state.resultUrl = null;
    }
  }

  function clearResult() {
    revokeResult();
    state.resultBlob = null;
    state.resultFilename = '';
    state.resultStale = false;
    els.resultImg.removeAttribute('src');
    els.resultImg.onload = null;
    els.resultImg.removeAttribute('style');
    els.resultImg.classList.remove('is-upscaled');
    els.downloadBtn.hidden = true;
    els.copyBtn.hidden = true;
    els.resultMeta.hidden = true;
    els.resultDim.textContent = '';
    els.resultBytes.textContent = '';
    els.resultTime.textContent = '';
    els.downloadBtn.removeAttribute('title');
    els.tabs.result.btn.classList.remove('is-stale');
    updateTabs();
    if (!state.resultBlob && state.activeTab === 'result') setTab(state.image ? 'original' : null);
    updateGenerateState();
    updatePreviewMeta();
    updatePreviewCaption();
  }

  function setResult(blob, filename) {
    revokeResult();
    state.resultBlob = blob;
    state.resultUrl = URL.createObjectURL(blob);
    state.resultFilename = filename;
    state.resultStale = false;
    els.tabs.result.btn.classList.remove('is-stale');
    els.resultImg.onload = () => {
      els.resultDim.textContent = els.resultImg.naturalWidth + ' × ' + els.resultImg.naturalHeight + ' px';
      fitResultImage();
      updatePreviewCaption();
    };
    els.resultImg.src = state.resultUrl;
    els.resultDim.textContent = '—';
    els.resultBytes.textContent = formatBytes(blob.size);
    els.resultTime.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    els.resultMeta.hidden = false;
    els.downloadBtn.hidden = false;
    els.copyBtn.hidden = false;
    els.downloadBtn.title = filename;
    updateTabs();
    setTab('result');
    updateGenerateState();
    updatePreviewMeta();
    updatePreviewCaption();
  }

  function paramsKey() {
    const parts = [];
    for (const [key, value] of new FormData(els.configForm).entries()) {
      if (typeof value === 'string') parts.push(key + '=' + value);
    }
    parts.sort();
    return parts.join('&');
  }

  function friendlyError(status, raw) {
    switch (status) {
      case 413:
        return '图片超过 10 MB，请压缩后再试。';
      case 429:
        return '请求过于频繁，请稍后再试。';
      case 503:
        return '服务器正忙，请稍后再试。';
      case 504:
        return '生成超时，请换一张更小的图片。';
      case 400:
        return raw ? '参数有误：' + raw : '参数有误，请检查设置。';
      default:
        return '生成失败（HTTP ' + status + '）' + (raw ? '：' + raw : '');
    }
  }

  async function generate() {
    if (state.busy) return;
    hideError();
    setStatus('');
    if (!state.file) {
      showError('请先选择一张图片。', true);
      els.dropzone.focus();
      return;
    }
    if (!els.configForm.reportValidity()) return;

    normalizeVersion();
    const geometry = updateGeometry();
    if (!geometry.valid) {
      showError(geometry.message, true);
      return;
    }
    const contentBytes = updateContentCount();
    if (contentBytes > MAX_CONTENT_BYTES) {
      showError('内容超出上限：' + contentBytes + ' / ' + MAX_CONTENT_BYTES + ' 字节。', true);
      els.content.focus();
      return;
    }

    const formData = new FormData(els.configForm);
    formData.set('qr_version', String(normalizeVersion()));
    formData.append('image', state.file);
    if (!formData.has('use_pattern')) formData.append('use_pattern', 'false');

    const keyAtStart = paramsKey();
    let changedDuringRequest = false;

    setBusy(true);
    setStatus('正在生成…', 'loading');
    try {
      const response = await fetch('/generate', { method: 'POST', body: formData });
      if (!response.ok) {
        const raw = (await response.text()).trim();
        throw new Error(friendlyError(response.status, raw));
      }
      const blob = await response.blob();
      if (!blob.size || (blob.type && !blob.type.startsWith('image/'))) {
        throw new Error('生成失败：服务器返回了无效内容。');
      }
      const filename = parseFilename(response.headers.get('Content-Disposition')) || defaultFilename();
      setResult(blob, filename);
      changedDuringRequest = keyAtStart !== paramsKey();
      setStatus('生成完成。', 'success');
      showToast('二维码已生成');
    } catch (err) {
      setStatus('');
      showError(err && err.message ? err.message : '生成失败，请稍后再试。', true);
    } finally {
      setBusy(false);
    }
    if (changedDuringRequest) markStale();
  }

  function downloadResult() {
    if (!state.resultBlob) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(state.resultBlob);
    link.download = state.resultFilename || defaultFilename();
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    showToast('已开始下载');
  }

  async function copyResult() {
    if (!state.resultBlob) return;
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
      showToast('当前浏览器不支持复制图片');
      return;
    }
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': state.resultBlob })]);
      showToast('已复制图片');
    } catch (err) {
      showToast('复制失败，请下载后使用');
    }
  }

  // ── Events ──
  function bindEvents() {
    document.querySelectorAll('.theme-btn').forEach((button) => {
      button.addEventListener('click', () => applyTheme(button.dataset.themeValue));
    });
    darkQuery.addEventListener('change', () => {
      if (state.theme === 'auto') applyTheme('auto', false);
    });

    els.dropzone.addEventListener('click', (event) => {
      if (event.target.closest('#file-remove')) return;
      if (state.busy) return;
      els.fileInput.click();
    });
    els.dropzone.addEventListener('keydown', (event) => {
      if (event.target !== els.dropzone) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!state.busy) els.fileInput.click();
      }
    });
    els.dropzone.addEventListener('dragenter', (event) => {
      event.preventDefault();
      dragDepth += 1;
      els.dropzone.classList.add('is-dragover');
    });
    els.dropzone.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    els.dropzone.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) els.dropzone.classList.remove('is-dragover');
    });
    els.dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      dragDepth = 0;
      els.dropzone.classList.remove('is-dragover');
      if (event.dataTransfer && event.dataTransfer.files.length) {
        handleFile(event.dataTransfer.files[0]);
      }
    });
    els.fileInput.addEventListener('change', () => {
      if (els.fileInput.files && els.fileInput.files.length) handleFile(els.fileInput.files[0]);
    });
    els.fileRemove.addEventListener('click', (event) => {
      event.stopPropagation();
      removeFile();
    });
    document.addEventListener('paste', (event) => {
      if (state.busy || !event.clipboardData) return;
      const items = Array.from(event.clipboardData.items || []);
      const item = items.find((entry) => entry.type && entry.type.startsWith('image/'));
      if (!item) return;
      const file = item.getAsFile();
      if (!file) return;
      event.preventDefault();
      handleFile(file);
    });
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('drop', (event) => event.preventDefault());
    window.addEventListener('resize', () => {
      if (state.activeTab === 'result') fitResultImage();
    });

    els.content.addEventListener('input', () => {
      updateContentCount();
      touchParams();
    });

    els.qrVersion.addEventListener('input', () => {
      updateGeometry();
      syncChips();
      touchParams();
    });
    els.qrVersion.addEventListener('blur', () => {
      const before = els.qrVersion.value;
      normalizeVersion();
      if (before !== els.qrVersion.value) {
        updateGeometry();
        syncChips();
        touchParams();
      }
    });
    els.scale.addEventListener('input', () => {
      updateGeometry();
      syncChips();
      touchParams();
    });

    [els.xAspect, els.yAspect, els.padL, els.padR].forEach((input) => {
      input.addEventListener('input', () => {
        updateGeometry();
        touchParams();
      });
    });

    els.threshold.addEventListener('input', () => {
      syncRange(els.threshold, els.thresholdVal);
      scheduleThresholdRender();
      updatePreviewCaption();
      touchParams();
    });
    els.colorThreshold.addEventListener('input', () => {
      syncRange(els.colorThreshold, els.colorThresholdVal);
      touchParams();
    });
    els.tint.addEventListener('input', () => {
      syncRange(els.tint, els.tintVal);
      touchParams();
    });

    els.modeRadios.forEach((radio) => {
      radio.addEventListener('change', () => {
        updateModeGroups();
        scheduleThresholdRender();
        touchParams();
      });
    });
    els.pattern.addEventListener('change', touchParams);

    document.querySelectorAll('.chip[data-target]').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (state.busy) return;
        const target = $(chip.dataset.target);
        if (!target) return;
        target.value = chip.dataset.value;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    els.fitAspect.addEventListener('click', () => {
      if (state.busy) return;
      if (!state.image) {
        showError('请先选择一张图片。');
        return;
      }
      setAspectFromImage(state.image.naturalWidth, state.image.naturalHeight);
      updateGeometry();
      touchParams();
    });

    TAB_KEYS.forEach((key) => {
      els.tabs[key].btn.addEventListener('click', () => setTab(key));
    });
    els.tablist.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const enabled = TAB_KEYS.map((key) => els.tabs[key]).filter((tab) => !tab.btn.disabled);
      if (!enabled.length) return;
      const current = enabled.findIndex((tab) => tab.btn.getAttribute('aria-selected') === 'true');
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const next = enabled[(current + delta + enabled.length) % enabled.length];
      event.preventDefault();
      next.btn.focus();
      next.btn.click();
    });

    els.generateBtn.addEventListener('click', generate);
    els.downloadBtn.addEventListener('click', downloadResult);
    els.copyBtn.addEventListener('click', copyResult);
    els.configForm.addEventListener('submit', (event) => {
      event.preventDefault();
      generate();
    });
  }

  function init() {
    applyTheme(storedTheme(), false);
    syncRange(els.threshold, els.thresholdVal);
    syncRange(els.colorThreshold, els.colorThresholdVal);
    syncRange(els.tint, els.tintVal);
    updateContentCount();
    updateModeGroups();
    updateGeometry();
    syncChips();
    updateTabs();
    setTab(null);
    updateGenerateState();
    updatePreviewMeta();
    updatePreviewCaption();
    bindEvents();
  }

  init();
})();
