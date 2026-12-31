// Public views only consume daily geographic counts and the existing sign-in counter.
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
  async function json(url, options = {}, timeout = 10000) {
    // Basemap requests already share one deadline, including the response bodies.
    let timer;
    if (!options.signal) {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), timeout);
      options = { ...options, signal: controller.signal };
    }
    try {
      const res = await fetch(url, options);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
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

  const versions = { china: '99adfeded522', world: '0fa8029cd379' };
  const oss = 'https://paper-tracker-data.oss-cn-shanghai.aliyuncs.com/maps/';
  const resources = new Map();
  const scopes = document.querySelectorAll('[data-map]');
  let layer = 'china';

  async function basemap(key) {
    const version = versions[key];
    const local = './data/' + key + '.json?v=' + version;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 45000);
    async function read(url) {
      const geo = await json(url, { signal: controller.signal, credentials: 'omit' });
      if (!geo?.features?.some((f) => f.geometry.type.endsWith('Polygon')))
        throw new Error('Invalid basemap');
      return geo;
    }
    let timer;
    try {
      if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return await read(local);
      // Start the local copy on an OSS error or slow connection. Keep the first complete JSON.
      const primary = read(oss + key + '.' + version + '.json');
      const backup = new Promise((resolve) => {
        timer = setTimeout(resolve, 2500);
        primary.catch(resolve);
      }).then(() => read(local));
      return await Promise.any([primary, backup]);
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
      controller.abort();
    }
  }

  async function snapshot() {
    const base = location.hostname.endsWith('.github.io') ? 'https://paper.huifeng.he.cn/' : './';
    const data = await json(base + 'data/footprints.json', { cache: 'no-cache', credentials: 'omit' }, 30000);
    if (!Array.isArray(data.provinces) || !data.through) throw new Error('Invalid summary');
    if (!Array.isArray(data.countries)) data.countries = [];
    return data;
  }

  // Share in-flight requests across switches. Retry only resources that failed.
  function resource(key) {
    if (!resources.has(key)) {
      const request = key === 'summary' ? snapshot() : basemap(key);
      resources.set(
        key,
        request.catch((error) => {
          resources.delete(key);
          console.warn('[footprints]', key, error);
          return null;
        }),
      );
    }
    return resources.get(key);
  }

  function draw(geo, rows, world) {
    const values = new Map(rows.map((r) => [r.name, r.value]));
    const max = Math.max(1, ...values.values());
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    // Keep islands and all boundary lines. Longitude and latitude in degrees.
    const project = world
      ? ([lon, lat]) => [(lon + 180) * 3, (90 - lat) * 3]
      : ([lon, lat]) => [(lon - 73) * 10, (54.5 - lat) * 11.8];
    svg.setAttribute('viewBox', world ? '0 0 1080 540' : '0 0 640 610');
    const paths = new Map(),
      buttons = new Map();
    const labels = [], dots = [];
    // Both layers use fixed geographic labels, never visitor coordinates.
    function addLabel(feature) {
      const { name, centroid, center } = feature.properties;
      const point = world ? feature.geometry.coordinates : centroid || center;
      if (!values.has(name) || !point) return;
      let [x, y] = project(point);
      const text = world ? name : shortName(name);
      const half = text.length * (world ? 22 : 11);
      const overlaps = (cy) => labels.some(
        (other) => Math.abs(other.x - x) < other.half + half + 6 && Math.abs(other.y - cy) < (world ? 48 : 29),
      );
      if (world) {
        x = Math.max(half, Math.min(1080 - half, x));
        // Prefer above, then below. Never cover another country's marker.
        y = [y - 46, y + 46].find((cy) =>
          cy > 22 && cy < 518 && !overlaps(cy) &&
          !dots.some((d) => Math.abs(d.x - x) < half + d.r + 3 && Math.abs(d.y - cy) < 25 + d.r),
        );
        if (y === undefined) return;
      } else if (overlaps(y)) return;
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
    for (const f of geo?.features || []) {
      const name = f.properties.name;
      if (f.geometry.type === 'Point') {
        if (!values.has(name)) continue;
        const [x, y] = project(f.geometry.coordinates);
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('cx', x);
        dot.setAttribute('cy', y);
        const r = 9 + 10 * Math.sqrt(values.get(name) / max);
        dot.setAttribute('r', r);
        dots.push({ x, y, r });
        paths.set(name, dot);
        bind(dot, name);
        svg.append(dot);
        continue;
      }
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
      } else shape.classList.add(world ? 'land' : 'boundary');
      svg.append(shape);
    }
    if (geo) {
      for (const row of rows) addLabel(geo.features.find((f) => f.properties.name === row.name));
    }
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
      if (event.pointerType !== 'mouse' || !event.target.matches('path:not(.boundary, .land), circle')) {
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
    if (geo) map.replaceChildren(svg, tip);
    else map.replaceChildren();
    focus('');
  }

  let generation = 0;
  function loadMap() {
    const current = ++generation;
    const world = layer === 'world';
    const unit = world ? '国家和地区' : '省级地区';
    for (const btn of scopes) btn.setAttribute('aria-pressed', String(btn.dataset.map === layer));
    map.classList.toggle('world', world);
    map.setAttribute('aria-label', unit + '签到分布');
    if (get('map-key')) get('map-key').textContent = world ? '圆点大小表示签到人次' : '';
    if (get('map-scale')) get('map-scale').hidden = world;
    let geo, summary;
    function render() {
      if (current !== generation) return;
      const names = geo && new Set(geo.features.map((f) => f.properties.name));
      const rows = (summary?.[world ? 'countries' : 'provinces'] || []).filter(
        (r) => r?.name && (!names || names.has(r.name)) && Number.isSafeInteger(r.value) && r.value >= 3,
      );
      draw(geo, rows, world);
      get('map-date').textContent = summary ? '截至 ' + summary.through : '';
      retry.hidden = geo !== null && summary !== null;
      const notices = [];
      if (!geo) notices.push(geo === null ? '底图暂不可用' : '正在加载底图…');
      if (!summary) notices.push(summary === null ? '地区汇总暂不可用' : '正在加载地区汇总…');
      if (summary)
        notices.push(rows.length ? '已展示 ' + rows.length + ' 个' + unit : '暂无达到公开条件的地区');
      status.textContent = notices.join(' · ');
    }
    render();
    resource(layer).then((data) => {
      geo = data;
      render();
    });
    resource('summary').then((data) => {
      summary = data;
      render();
    });
  }
  function open() {
    if (started) return;
    started = true;
    retry.onclick = loadMap;
    for (const btn of scopes) {
      btn.onclick = () => {
        if (btn.dataset.map === layer) return;
        layer = btn.dataset.map;
        loadMap();
      };
    }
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
