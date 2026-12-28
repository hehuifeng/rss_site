// Public views only consume a daily province summary and the existing sign-in counter.
const Footprints = (() => {
  const get = (name) => document.getElementById(name);
  const number = get('been-here-num');
  const stamp = get('been-here-btn');
  const message = get('been-here-mine');
  const map = get('map');
  const hint = get('map-hint');
  const list = get('regions');
  const status = get('map-status');
  const retry = get('map-retry');
  let started = false,
    total = null;

  function mine() {
    const clicks = Number(localStorage.getItem('pt_been_here_clicks'));
    const seq = Number(localStorage.getItem('pt_been_here_seq'));
    if (clicks)
      message.textContent =
        '本机已签到 ' + clicks + ' 次' + (seq ? ' · 最近第 ' + seq.toLocaleString() + ' 次' : '');
  }
  function count(n) {
    if (!Number.isSafeInteger(n) || n < 0) return;
    total = Math.max(n, total ?? 0);
    number.textContent = total.toLocaleString();
  }
  async function json(url, options = {}) {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000), ...options });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }
  async function sign() {
    if (stamp.disabled) return;
    stamp.disabled = true;
    stamp.setAttribute('aria-busy', 'true');
    message.textContent = '正在记录…';
    try {
      const data = await json(_M + '/been_here', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uv_id: getUvId() }),
        keepalive: true,
      });
      if (!data.ok || !Number.isSafeInteger(data.total)) throw new Error('Invalid response');
      count(data.total);
      message.textContent = '签到成功 · 第 ' + data.total.toLocaleString() + ' 次';
      try {
        localStorage.setItem(
          'pt_been_here_clicks',
          String((Number(localStorage.getItem('pt_been_here_clicks')) || 0) + 1),
        );
        localStorage.setItem('pt_been_here_seq', String(data.my_seq || data.total));
        localStorage.setItem('pt_bh_total', String(data.total));
      } catch {}
      if (!motion.matches && stamp.animate) {
        number.animate([{ transform: 'scale(1.13)' }, { transform: 'scale(1)' }], {
          duration: 280,
          easing: 'ease-out',
        });
        stamp
          .querySelector('svg')
          .animate(
            [
              { transform: 'translateY(-5px)' },
              { transform: 'translateY(2px)' },
              { transform: 'translateY(0)' },
            ],
            { duration: 340 },
          );
        const plus = document.createElement('span');
        plus.className = 'plus';
        plus.textContent = '+1';
        plus.setAttribute('aria-hidden', 'true');
        stamp.append(plus);
        plus.animate(
          [
            { transform: 'translateY(0)', opacity: 1 },
            { transform: 'translateY(-32px)', opacity: 0 },
          ],
          { duration: 700, easing: 'ease-out' },
        ).onfinish = () => plus.remove();
      }
    } catch {
      message.textContent = '未能确认签到，请检查网络后重试';
    } finally {
      stamp.disabled = false;
      stamp.removeAttribute('aria-busy');
    }
  }

  // GitHub Pages doesn't host data/. Only fetch public files from the origin.
  async function publicFile(file) {
    const source = location.hostname.endsWith('.github.io')
      ? 'https://paper.huifeng.he.cn/data/'
      : './data/';
    return json(source + file, { cache: 'no-cache', credentials: 'omit' });
  }

  function draw(geo, summary) {
    const names = new Set(geo.features.map((f) => f.properties.name).filter(Boolean));
    const rows = summary.provinces.filter(
      (r) => names.has(r.name) && Number.isSafeInteger(r.value) && r.value >= 3,
    );
    const values = new Map(rows.map((r) => [r.name, r.value]));
    const max = Math.max(1, ...values.values());
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    // Keep islands and all boundary lines. Longitude and latitude in degrees.
    const project = ([lon, lat]) => [(lon - 73) * 10, (54.5 - lat) * 11.8];
    svg.setAttribute('viewBox', '0 0 640 610');
    const paths = new Map(),
      buttons = new Map();
    const labels = [];
    // Labels sit on province geometry, never at visitor coordinates.
    function addLabel(feature) {
      const { name, centroid, center } = feature.properties;
      if (!values.has(name) || !(centroid || center)) return;
      const [x, y] = project(centroid || center);
      const text = shortName(name);
      const half = text.length * 11;
      if (
        labels.some((other) => Math.abs(other.x - x) < other.half + half + 6 && Math.abs(other.y - y) < 29)
      )
        return;
      const label = document.createElementNS(ns, 'text');
      label.setAttribute('x', x);
      label.setAttribute('y', y);
      label.textContent = text;
      labels.push({ x, y, half, label });
    }
    function shortName(name) {
      return name.replace(/(维吾尔自治区|壮族自治区|回族自治区|自治区|特别行政区|省|市)$/, '');
    }
    let pinned = '';
    function focus(name) {
      for (const [key, path] of paths) path.classList.toggle('highlight', key === name);
      for (const [key, btn] of buttons) {
        btn.classList.toggle('highlight', key === name);
        btn.setAttribute('aria-pressed', String(key === pinned));
      }
      hint.textContent = !name
        ? '选择地区查看签到人次'
        : name + ' · ' + (values.has(name) ? values.get(name).toLocaleString() + ' 人次' : '暂无公开数据');
    }
    function bind(el, name) {
      el.onpointerenter = () => focus(name);
      el.onpointerleave = () => focus(pinned);
      el.onfocus = () => focus(name);
      el.onblur = () => focus(pinned);
      el.onclick = () => {
        pinned = pinned === name ? '' : name;
        focus(pinned);
      };
    }
    for (const f of geo.features) {
      const name = f.properties.name;
      const polygons = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      const shape = document.createElementNS(ns, 'path');
      const rings = polygons.flat();
      shape.setAttribute(
        'd',
        rings
          .map(
            (ring) =>
              'M' +
              ring
                .map((point) =>
                  project(point)
                    .map((x) => x.toFixed(1))
                    .join(','),
                )
                .join('L') +
              'Z',
          )
          .join(''),
      );
      shape.setAttribute('fill-rule', 'evenodd');
      if (name) {
        const value = values.get(name);
        if (value) shape.style.setProperty('--tone', Math.ceil(24 + 65 * Math.sqrt(value / max)) + '%');
        paths.set(name, shape);
        bind(shape, name);
      } else shape.classList.add('boundary');
      svg.append(shape);
    }
    for (const row of rows) addLabel(geo.features.find((f) => f.properties.name === row.name));
    for (const item of labels) svg.append(item.label);
    list.replaceChildren();
    for (const { name, value } of rows) {
      const item = document.createElement('li'),
        button = document.createElement('button');
      const meter = document.createElement('span'),
        count = document.createElement('b'),
        track = document.createElement('div');
      track.append(meter);
      meter.style.setProperty('--amount', value / max);
      count.textContent = value.toLocaleString();
      button.append(name, track, count);
      item.append(button);
      list.append(item);
      buttons.set(name, button);
      bind(button, name);
    }
    const tip = document.createElement('span');
    tip.className = 'map-tip';
    // Translate relative to the map, never to the page. No easing on pointer tracking.
    svg.onpointermove = (event) => {
      if (event.pointerType !== 'mouse' || !event.target.matches('path:not(.boundary)')) {
        tip.hidden = true;
        return;
      }
      const rect = map.getBoundingClientRect();
      if (tip.textContent !== hint.textContent) tip.textContent = hint.textContent;
      tip.hidden = false;
      const x = Math.max(0, Math.min(event.clientX - rect.left + 14, rect.width - tip.offsetWidth));
      const y = Math.max(0, event.clientY - rect.top - tip.offsetHeight - 10);
      tip.style.transform = `translate3d(${x}px,${y}px,0)`;
    };
    svg.onpointerleave = () => {
      tip.hidden = true;
    };
    tip.hidden = true;
    map.replaceChildren(svg, tip);
    focus('');
    get('map-date').textContent = '截至 ' + summary.through;
    status.textContent = rows.length
      ? '已展示 ' + rows.length + ' 个省级地区'
      : '暂时没有达到公开条件的地区';
  }
  async function loadMap() {
    retry.hidden = true;
    status.textContent = '正在加载地区汇总…';
    try {
      draw(...(await Promise.all([publicFile('china.json'), publicFile('footprints.json')])));
    } catch {
      status.textContent = '地区汇总暂不可用，仍可签到。';
      retry.hidden = false;
    }
  }
  function open() {
    if (started) return;
    started = true;
    retry.onclick = loadMap;
    stamp.onclick = sign;
    loadMap();
    try {
      mine();
    } catch {}
    json(_M + '/been_here')
      .then((data) => count(data.total))
      .catch(() => {
        if (total == null) number.textContent = '—';
      });
  }
  return { open };
})();
