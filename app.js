'use strict';
(function () {
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var NATIVE = window.AndroidApp || null;   // có khi chạy trong ứng dụng Android (APK), xem thư mục android
  var app = $('#app'), layer = $('#layer'), fileInput = $('#file');
  var db = null;          // dữ liệu danh bạ đang dùng
  var pending = null;     // file vừa chọn, đang chờ đăng nhập
  var units = {}, teams = {}, people = {};
  var PER_PAGE = 50;
  var vault = null;       // file mã hóa đang lưu trong máy, dùng để mở lại sau khi đăng xuất
  var prefs = { size: 'm', unit: 0, account: '' };
  var views = {};         // trạng thái từng màn hình: từ khóa tìm, số trang, vị trí cuộn
  var offlineReady = false;

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  function icon(n) { return '<svg class="ic" aria-hidden="true"><use href="#i-' + n + '"/></svg>'; }
  function toast(t) { var e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(function () { e.classList.remove('on'); }, 2200); }

  /* ---------- Lưu trữ trong máy (IndexedDB) ---------- */
  function store(mode, fn) {
    return new Promise(function (ok, no) {
      var r = indexedDB.open('danhba', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('kv'); };
      r.onerror = function () { no(r.error); };
      r.onsuccess = function () {
        var d = r.result, t = d.transaction('kv', mode), q = fn(t.objectStore('kv'));
        t.oncomplete = function () { d.close(); ok(q.result); };
        t.onerror = t.onabort = function () { d.close(); no(t.error); };
      };
    });
  }

  /* ---------- Mở file dữ liệu bằng tài khoản ---------- */
  function bytes(b64) { var s = atob(b64), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
  function utf8(s) { return new TextEncoder().encode(s); }
  function aesOpen(rawKey, iv, data) {
    return crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']).then(function (k) {
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, k, bytes(data));
    });
  }
  function parseFile(text) {
    var f; try { f = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { return null; }
    return f && f.format === 'danhba-cax' && f.version === 1 && Array.isArray(f.accounts) && f.data ? f : null;
  }
  // Trả về dữ liệu nếu đúng tài khoản, null nếu sai
  async function unlock(f, username, password) {
    var name = utf8(username.trim().replace(/[A-Z]/g, function (c) { return c.toLowerCase(); }));
    var salt = bytes(f.salt), buf = new Uint8Array(salt.length + name.length);
    buf.set(salt); buf.set(name, salt.length);
    var id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    var acc = f.accounts.find(function (a) { return a.id === id; });
    if (!acc) return null;
    var secret = acc.type === 'bcrypt' ? await bcrypt.hash(password, acc.bsalt) : md5(password);
    var base = await crypto.subtle.importKey('raw', utf8(secret), 'PBKDF2', false, ['deriveBits']);
    var key = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes(acc.salt), iterations: acc.rounds }, base, 256);
    var dataKey;
    try { dataKey = await aesOpen(key, acc.iv, acc.key); } catch (e) { return null; }
    var data = JSON.parse(new TextDecoder().decode(await aesOpen(dataKey, f.iv, f.data)));
    data.created = f.created; data.account = username.trim();
    data.fullname = (data.names && data.names[id]) || ''; delete data.names;
    return data;
  }

  /* ---------- Tìm kiếm không phân biệt dấu, hoa thường ---------- */
  // Mỗi ký tự cho ra đúng một ký tự, để biết vị trí cần tô màu trong tên gốc
  function fold(s) {
    return Array.from(s.normalize('NFC').toLowerCase(), function (c) { return c === 'đ' ? 'd' : c.normalize('NFD').charAt(0); }).join('');
  }
  function digits(s) { return s.replace(/\D/g, ''); }
  function setData(d) {
    db = d; units = {}; teams = {}; people = {};
    d.units.forEach(function (u) { u.n = u.n.normalize('NFC'); u.f = fold(u.n); u.c = 0; units[u.id] = u; });
    // File xuất từ bản cũ không có đội: hiển thị như trước
    (d.teams || []).forEach(function (t) { t.n = t.n.normalize('NFC'); t.c = 0; teams[t.id] = t; });
    d.people.forEach(function (p) {
      p.n = p.n.normalize('NFC'); p.f = fold(p.n); p.pf = fold(p.p); p.d = digits(p.m) + ' ' + digits(p.l);
      people[p.id] = p; units[p.u].c++; if (teams[p.t]) teams[p.t].c++;
    });
  }
  function search(q) {
    var raw = q.trim().normalize('NFC').toLowerCase(), f = fold(raw), words = f.split(/\s+/), num = /^[\d\s.+()-]+$/.test(raw) ? digits(raw) : '';
    var all = function (hay) { return words.every(function (w) { return hay.indexOf(w) >= 0; }); };
    // Điểm nhỏ xếp trước: đúng cả dấu, đầu từ, có chứa, rồi mới đến các từ rời
    var score = function (name, folded) {
      if (name.toLowerCase().indexOf(raw) >= 0 && raw !== f) return 0;
      if ((' ' + folded).indexOf(' ' + f) >= 0) return 1;
      if (folded.indexOf(f) >= 0) return 2;
      return all(folded) ? 3 : 9;
    };
    var pick = function (list, fn) {
      return list.map(function (x, i) { return { x: x, s: fn(x), i: i }; }).filter(function (r) { return r.s < 9; })
        .sort(function (a, b) { return a.s - b.s || a.i - b.i; }).map(function (r) { return r.x; });
    };
    return {
      words: words,
      units: pick(db.units, function (u) { return score(u.n, u.f); }),
      people: pick(db.people, function (p) {
        var s = score(p.n, p.f);
        if (s === 9 && num && p.d.indexOf(num) >= 0) s = 4;
        if (s === 9 && all(p.f + ' ' + p.pf)) s = 5;
        return s;
      })
    };
  }
  function mark(text, words) {
    if (!words) return esc(text);
    var chars = Array.from(text), f = fold(text), on = [];
    words.forEach(function (w) { if (w) for (var i = f.indexOf(w); i >= 0; i = f.indexOf(w, i + 1)) for (var j = 0; j < w.length; j++) on[i + j] = true; });
    var out = '';
    chars.forEach(function (c, i) { if (on[i] && !on[i - 1]) out += '<mark>'; out += esc(c); if (on[i] && !on[i + 1]) out += '</mark>'; });
    return out;
  }

  /* ---------- Số điện thoại ---------- */
  // Một ô có thể ghi nhiều số, cách nhau bằng / ; , hoặc " - "
  function numbers(s) { return s.split(/[\/;,\n]|\s[-–]\s/).map(function (x) { return x.trim(); }).filter(function (x) { return digits(x).length >= 3; }); }
  function dialable(s) { return (/^\s*\+/.test(s) ? '+' : '') + digits(s); }
  function pretty(s) { var d = digits(s); return /^\s*0/.test(s) && d.length === 10 ? d.replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3') : /^\s*0/.test(s) && d.length === 11 ? d.replace(/(\d{4})(\d{4})(\d{3})/, '$1 $2 $3') : s; }

  // Số trực ban của đơn vị: mỗi dòng có thể có nhãn, ví dụ "tại Long An: 02723.989.235"
  function duty(u, link) {
    return (u.d || '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean).map(function (line, i) {
      var cut = line.lastIndexOf(':'), label = cut < 0 ? '' : line.slice(0, cut).trim();
      if (!label) label = i ? '' : 'Trực ban'; else if (/^tại\s/.test(label)) label = 'Trực ban ' + label;
      var nums = line.slice(cut + 1).split(/[\/;,]|\s[-–]\s/).map(function (x) { return x.trim(); }).filter(Boolean).map(function (n) {
        return link && digits(n).length >= 3 ? '<a href="tel:' + dialable(n) + '">' + icon('call') + esc(pretty(n)) + '</a>' : digits(n).length >= 3 ? '<span class="nw">' + esc(pretty(n)) + '</span>' : esc(n);
      });
      return (label ? esc(label) + ': ' : '') + nums.join(link ? ' ' : ', ');
    });
  }

  /* ---------- Danh sách ---------- */
  // Biểu tượng chức vụ ở góc: '' hoặc file cũ = mặc định (cấp trưởng có ngôi sao), 'none' = không hiện
  function badge(p) {
    var name = p.k ? 'cv-' + p.k : p.s === 1 ? 'star' : '';
    return name && document.getElementById('i-' + name) ? '<svg class="ic pi' + (p.i ? ' cx cx-' + esc(p.i) : '') + '" aria-hidden="true"><use href="#i-' + name + '"/></svg>' : '';
  }
  function avatar(p) {
    var w = p.n.split(/\s+/), t = Array.from(w[0] || '')[0] || '';
    if (w.length > 1) t += Array.from(w[w.length - 1])[0];
    return '<span class="av ' + (p.c ? 'cx cx-' + esc(p.c) : 'k' + p.s) + '" aria-hidden="true">' + esc(t.toUpperCase()) + badge(p) + '</span>';
  }
  var ARROW = '<svg class="ic go" aria-hidden="true"><use href="#i-next"/></svg>';
  function unitRow(u, words) {
    return '<div class="row"><button data-unit="' + u.id + '"><span class="av sq">' + icon('unit') + '</span><span class="t"><b>' + mark(u.n, words) + '</b>' + duty(u).map(function (x) { return '<small>' + x + '</small>'; }).join('') + '<small>' + u.c + ' cán bộ</small></span>' + ARROW + '</button></div>';
  }
  function personRow(p, words, inUnit) {
    var n = numbers(p.m).concat(numbers(p.l))[0];
    return '<div class="row"><button data-person="' + p.id + '">' + avatar(p) + '<span class="t"><b>' + mark(p.n, words) + '</b><small>' + esc(p.p) + '</small>' + (inUnit ? '' : '<small>' + esc(units[p.u].n + (teams[p.t] ? ' - ' + teams[p.t].n : '')) + '</small>') + '</span></button>' +
      (n ? '<a class="dial" href="tel:' + dialable(n) + '" aria-label="Gọi ' + esc(p.n) + '">' + icon('call') + esc(pretty(n)) + '</a>' : '') + '</div>';
  }
  function section(title, count, rows) { return '<div class="sec"><span>' + title + '</span><span>' + count + '</span></div><div class="list">' + rows + '</div>'; }
  // Dòng tên đội, chèn trước người đầu tiên của mỗi đội trong màn hình đơn vị
  function teamHead(p, prev) {
    var t = teams[p.t];
    return t && (!prev || prev.t !== p.t) ? '<div class="team"><span>' + esc(t.n) + '</span><span>' + t.c + ' cán bộ</span></div>' : '';
  }
  // Danh sách cán bộ, mỗi trang 50 người
  function peopleSection(title, list, view, words, inUnit) {
    var total = list.length, pages = Math.max(1, Math.ceil(total / PER_PAGE)), page = view.page = Math.min(Math.max(1, view.page), pages), from = (page - 1) * PER_PAGE;
    var h = section(title, total, list.slice(from, from + PER_PAGE).map(function (p, i, a) { return (inUnit ? teamHead(p, a[i - 1]) : '') + personRow(p, words, inUnit); }).join(''));
    if (pages > 1) {
      var opts = ''; for (var i = 1; i <= pages; i++) opts += '<option value="' + i + '"' + (i === page ? ' selected' : '') + '>Trang ' + i + ' / ' + pages + '</option>';
      h += '<nav class="pager" aria-label="Chuyển trang"><button data-page="' + (page - 1) + '"' + (page === 1 ? ' disabled' : '') + '>' + icon('back') + 'Trước</button><select id="page" aria-label="Chọn trang">' + opts + '</select><button data-page="' + (page + 1) + '"' + (page === pages ? ' disabled' : '') + '>Sau' + icon('next') + '</button></nav>' +
        '<p class="range">Hiển thị ' + (from + 1) + '–' + Math.min(total, from + PER_PAGE) + ' trên ' + total + ' cán bộ</p>';
    }
    return h;
  }
  function nothing(q) { return '<div class="none">' + icon('find') + '<p>Không tìm thấy kết quả nào khớp với “' + esc(q.trim()) + '”.</p></div>'; }

  /* ---------- Các màn hình ---------- */
  function top(title, sub, logo) {
    return '<div class="bar">' + (logo && /^data:image\/png;base64,/.test(db.logo) ? '<img src="' + esc(db.logo) + '" alt="">' : '') + '<div><h1' + (logo ? '' : ' class="title"') + '>' + esc(title) + '</h1>' + (sub ? '<p>' + sub + '</p>' : '') + '</div></div>';
  }
  function tabs(active) {
    return '<nav class="tabs" aria-label="Mục chính">' + [['units', 'units', 'Đơn vị'], ['people', 'people', 'Cán bộ'], ['settings', 'gear', 'Cài đặt']].map(function (t) {
      return '<button data-tab="' + t[0] + '"' + (t[0] === active ? ' aria-current="page"' : '') + '>' + icon(t[1]) + t[2] + '</button>';
    }).join('') + '</nav>';
  }
  function listHtml(s) {
    var view = views[viewKey(s)], q = view.q, r;
    if (s.v === 'unit') {
      var list = db.people.filter(function (p) { return p.u === s.id; });
      return list.length ? peopleSection('Cán bộ', list, view, null, true) : '<div class="none">' + icon('unit') + '<p>Đơn vị này chưa có cán bộ trong danh bạ.</p></div>';
    }
    if (s.v === 'people') {
      if (!q.trim()) return peopleSection('Tất cả cán bộ', db.people, view);
      r = search(q); return r.people.length ? peopleSection('Kết quả', r.people, view, r.words) : nothing(q);
    }
    if (!q.trim()) return section('Tất cả đơn vị', db.units.length, db.units.map(function (u) { return unitRow(u); }).join(''));
    r = search(q);
    return (r.units.length ? section('Đơn vị', r.units.length, r.units.map(function (u) { return unitRow(u, r.words); }).join('')) : '') +
      (r.people.length ? peopleSection('Cán bộ', r.people, view, r.words) : '') || nothing(q);
  }
  function refresh() { $('#out').innerHTML = listHtml(cur()); }
  function searchPage(s) {
    var isUnits = s.v === 'units', view = views[s.v];
    app.innerHTML = '<header class="top">' + (isUnits ? top(db.org, db.units.length + ' đơn vị, ' + db.people.length + ' cán bộ', true) : top('Cán bộ')) +
      '<div class="search">' + icon('find') + '<input type="search" id="q" placeholder="' + (isUnits ? 'Tìm đơn vị, cán bộ, số điện thoại' : 'Tìm tên, chức vụ, số điện thoại') + '" aria-label="Tìm kiếm" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"><button class="round" id="clear" aria-label="Xóa chữ tìm kiếm">' + icon('x') + '</button></div></header><main id="out"></main>' + tabs(s.v);
    var q = $('#q'), show = function () { $('#clear').style.display = view.q ? '' : 'none'; refresh(); };
    var set = function (text) { view.q = text; view.page = 1; show(); window.scrollTo(0, 0); };
    q.value = view.q; show();
    q.addEventListener('input', function () { set(q.value); });
    q.addEventListener('keydown', function (e) { if (e.key === 'Enter') q.blur(); });
    $('#clear').addEventListener('click', function () { q.value = ''; set(''); q.focus(); });
  }
  function unitPage(s) {
    var u = units[s.id];
    app.innerHTML = '<header class="top"><div class="bar"><button class="round back" data-back aria-label="Quay lại">' + icon('back') + '</button><div><h1>' + esc(u.n) + '</h1>' + duty(u, true).map(function (x) { return '<p class="duty">' + x + '</p>'; }).join('') + '<p>' + u.c + ' cán bộ</p></div></div></header><main id="out"></main>' + tabs(s.t || 'units');
    refresh();
  }
  function setRow(ic, color, title, sub, attr) {
    var tag = attr ? 'button' : 'div';
    return '<' + tag + ' class="set"' + (attr ? ' ' + attr : '') + '><span class="tint ' + color + '">' + icon(ic) + '</span><span><span class="t"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></span>' + (attr ? ARROW : '') + '</span></' + tag + '>';
  }
  function group(title, rows) { return (title ? '<h2 class="head">' + title + '</h2>' : '<div style="height:14px"></div>') + '<div class="list">' + rows + '</div>'; }
  function when(iso) { var d = new Date(iso), z = function (n) { return ('0' + n).slice(-2); }; return z(d.getHours()) + ':' + z(d.getMinutes()) + ' ' + z(d.getDate()) + '/' + z(d.getMonth() + 1) + '/' + d.getFullYear(); }
  function settingsPage() {
    var def = units[prefs.unit];
    app.innerHTML = '<header class="top">' + top('Cài đặt') + '</header><main>' +
      group('', setRow('user', '', db.fullname || db.account, 'Tài khoản ' + db.account) + setRow('out', 'red', 'Đăng xuất', 'Khóa danh bạ, đăng nhập lại mới xem được', 'data-logout')) +
      group('Dữ liệu', setRow('file', 'blue', 'Nhập file dữ liệu mới', 'Thay thế toàn bộ dữ liệu trong máy', 'data-pick') + setRow('db', 'gold', db.units.length + ' đơn vị, ' + db.people.length + ' cán bộ', 'Xuất lúc ' + when(db.created)) +
        (offlineReady ? setRow('cloud', 'ok', 'Đã lưu xong ứng dụng', 'Dùng được khi không có mạng') : setRow('cloud', 'ok', 'Chưa lưu xong ứng dụng', 'Giữ ứng dụng mở khi có mạng thêm một lát'))) +
      '<p class="hint">Dữ liệu chỉ nằm trong máy này, không có trên internet. Quản trị viên gửi file du-lieu-danhba.json mỗi khi danh bạ thay đổi.</p>' +
      group('Khi mở ứng dụng', setRow('pin', 'red', 'Đơn vị mặc định', def ? def.n : 'Chưa chọn', 'data-set="unit"')) +
      group('Cỡ chữ', '<div class="seg">' + [['m', 'Vừa'], ['l', 'Lớn'], ['xl', 'Rất lớn']].map(function (z) { return '<button data-size-pick="' + z[0] + '" aria-pressed="' + (prefs.size === z[0]) + '">' + z[1] + '</button>'; }).join('') + '</div>') +
      group('Khác', setRow('phone', '', NATIVE ? 'Cài trên điện thoại khác' : 'Cài lên Màn hình chính', 'Hướng dẫn từng bước', 'data-set="install"') + setRow('trash', 'red', 'Xóa dữ liệu khỏi máy', 'Dùng khi đổi máy hoặc bàn giao máy', 'data-wipe')) +
      '<footer class="foot">© 2027 - Bản quyền Đội Viễn thông - Cơ yếu.<br>Xây dựng bởi Xuân Mạnh - Phone: <a href="tel:0784240785">0784.240785</a></footer></main>' + tabs('settings');
  }

  /* ---------- Bảng trượt từ dưới lên ---------- */
  function sheet(html, label) { layer.innerHTML = '<div class="shade"><div class="sheet" role="dialog" aria-modal="true" aria-label="' + esc(label) + '" tabindex="-1">' + html + '</div></div>'; document.body.style.overflow = 'hidden'; $('.sheet').focus({ preventScroll: true }); }
  function closeLayer() { layer.innerHTML = ''; document.body.style.overflow = ''; }
  function personSheet(id, inUnit) {
    var p = people[id], u = units[p.u], mob = numbers(p.m), all = mob.concat(numbers(p.l)), first = all[0], h;
    h = '<h2>' + esc(p.n) + '</h2><p>' + esc(p.p) + '</p>' + (teams[p.t] ? '<p>' + esc(teams[p.t].n) + '</p>' : '') + '<p>' + esc(u.n) + '</p>' + (p.g ? '<p>' + esc(p.g) + '</p>' : '');
    if (first) {
      var d = dialable(first);
      h += '<a class="big" href="tel:' + d + '">' + esc(pretty(first)) + '</a><div class="trio' + (mob.length ? '' : ' duo') + '"><a class="tile go" href="tel:' + d + '">' + icon('call') + 'Gọi</a>' +
        (mob.length ? '<a class="tile" href="sms:' + d + '">' + icon('sms') + 'Nhắn tin</a>' : '') + '<button class="tile" data-copy="' + esc(d) + '">' + icon('copy') + 'Sao chép số</button></div>';
      all.slice(1).forEach(function (n, i) { var isMob = i + 1 < mob.length; h += '<a class="wide" href="tel:' + dialable(n) + '">' + icon(isMob ? 'call' : 'desk') + (isMob ? 'Gọi số khác: ' : 'Gọi máy bàn: ') + esc(pretty(n)) + '</a>'; });
    } else h += '<p style="margin:16px 0">Chưa có số điện thoại.</p>';
    if (!inUnit) h += '<button class="wide" data-goto="' + u.id + '">' + icon('unit') + 'Xem ' + esc(u.n) + '</button>';
    sheet(h + '<button class="wide" data-back>Đóng</button>', p.n);
  }
  var STEPS = '<ol class="steps"><li><span>Mở trang này bằng <b>Safari</b>.</span></li><li><span>Bấm nút Chia sẻ ' + icon('share') + '. Nếu không thấy, bấm <b>•••</b> rồi chọn <b>Chia sẻ</b>.</span></li><li><span>Kéo xuống, chọn <b>Thêm vào Màn hình chính</b>.</span></li><li><span>Nếu có mục <b>Mở dưới dạng ứng dụng web</b>, để ở trạng thái bật. Bấm <b>Thêm</b>.</span></li><li><span>Mở biểu tượng <b>Danh bạ</b> ngoài màn hình chính rồi nhập file dữ liệu tại đó.</span></li></ol>';
  var STEPS_APK = '<ol class="steps"><li><span>Gửi file <b>DanhBa.apk</b> sang điện thoại Android khác (Zalo, cáp USB hoặc thẻ nhớ).</span></li><li><span>Trên điện thoại đó, mở ứng dụng <b>Tệp</b> (hoặc <b>File của bạn</b>) và bấm vào file.</span></li><li><span>Nếu máy hỏi, bật <b>Cho phép từ nguồn này</b> rồi quay lại.</span></li><li><span>Bấm <b>Cài đặt</b>, sau đó <b>Mở</b> và nhập file dữ liệu.</span></li></ol>';
  function settingSheet(kind) {
    if (kind === 'install' && NATIVE) return sheet('<h2>Cài trên điện thoại khác</h2>' + STEPS_APK + '<button class="wide" data-back>Đóng</button>', 'Cài trên điện thoại khác');
    if (kind === 'install') return sheet('<h2>Cài lên Màn hình chính</h2>' + (installed ? '<p>Ứng dụng đang chạy từ Màn hình chính của máy này. Các bước dưới đây dành cho máy khác.</p>' : '') + STEPS + '<button class="wide" data-back>Đóng</button>', 'Cài lên Màn hình chính');
    var pick = function (id, name) { return '<button data-default="' + id + '" aria-pressed="' + ((units[prefs.unit] ? prefs.unit : 0) === id) + '">' + esc(name) + '</button>'; };
    sheet('<h2>Đơn vị mặc định</h2><p>Mở ứng dụng là vào thẳng danh sách cán bộ của đơn vị này.</p><div class="picks">' + pick(0, 'Không chọn') + db.units.map(function (u) { return pick(u.id, u.n); }).join('') + '</div><button class="wide" data-back>Đóng</button>', 'Đơn vị mặc định');
  }

  /* ---------- Đăng nhập, nhập dữ liệu ---------- */
  function readyText() { return offlineReady ? 'Ứng dụng đã lưu vào máy, dùng được khi không có mạng.' : 'Đang lưu ứng dụng vào máy, hãy giữ kết nối mạng…'; }
  function welcome(err) {
    app.innerHTML = '<div class="page"><img src="icon-192.png" alt=""><h1>Danh bạ</h1><p>Chọn file du-lieu-danhba.json đã lưu trong máy để bắt đầu.</p><div class="card"><button class="wide go" style="margin:0" data-pick>' + icon('file') + 'Chọn file dữ liệu</button>' + (err ? '<div class="err" role="alert">' + esc(err) + '</div>' : '') + '</div><p class="ready" id="ready">' + readyText() + '</p></div>';
  }
  function loginForm(label, x) {
    return '<form class="login"><label for="' + x + 'lu">Tên đăng nhập</label><input id="' + x + 'lu" required autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false"><label for="' + x + 'lp">Mật khẩu</label><input id="' + x + 'lp" type="password" required autocomplete="current-password"><div class="lerr"></div><button class="wide go" style="margin-top:18px">' + icon('lock') + '<span>' + label + '</span></button></form>';
  }
  function lockPage() {
    app.innerHTML = '<div class="page"><img src="icon-192.png" alt=""><h1>Danh bạ đã khóa</h1><p>Đăng nhập để xem danh bạ.</p><div class="card">' + loginForm('Đăng nhập', 'a') + '</div><button class="link" data-pick>Nhập file dữ liệu khác</button></div>';
    $('#alu').value = prefs.account || '';
    bindLogin(vault, 'Đăng nhập', 'Sai tên đăng nhập hoặc mật khẩu.');
  }
  function loginSheet() {
    sheet('<h2>Đăng nhập để nhập dữ liệu</h2><p>Dùng tài khoản đã được cấp trên trang quản trị danh bạ.</p>' + loginForm('Đăng nhập và nhập dữ liệu', 'b') + '<button type="button" class="wide" data-cancel>Hủy</button>', 'Đăng nhập');
    bindLogin(pending, 'Đăng nhập và nhập dữ liệu', 'Sai tên đăng nhập hoặc mật khẩu. Bạn không được quyền nhập dữ liệu này vào điện thoại.', true);
  }
  function bindLogin(file, label, denied, importing) {
    var form = $('.login', importing ? layer : app);
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var b = $('.go', form), t = $('span', b), err = '', data = null, pw = $('[type=password]', form), box = $('.lerr', form);
      if (b.disabled) return;
      b.disabled = true; t.textContent = 'Đang kiểm tra…'; box.innerHTML = '';
      await new Promise(function (r) { setTimeout(r, 50); });
      try { data = await unlock(file, $('input', form).value, pw.value); if (!data) err = denied; }
      catch (x) { err = 'File dữ liệu bị hỏng. Hãy xuất lại file trên máy tính rồi thử lại.'; }
      if (!form.isConnected) return;
      if (data) {
        try {
          prefs.account = data.account;
          await store('readwrite', function (s) { s.put(file, 'file'); s.put(prefs, 'prefs'); return s.put(data, 'data'); });
        } catch (x) { err = 'Không lưu được vào điện thoại. Hãy kiểm tra dung lượng trống rồi thử lại.'; }
      }
      if (err) {
        b.disabled = false; t.textContent = label; pw.value = '';
        box.innerHTML = '<div class="err" role="alert">' + err + '</div>'; return;
      }
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
      vault = file; pending = null; setData(data); closeLayer(); openFirst();
      if (importing) toast('Đã nhập ' + data.people.length + ' cán bộ, ' + data.units.length + ' đơn vị');
    });
  }
  fileInput.addEventListener('change', async function () {
    var f = fileInput.files[0]; if (!f) return;
    var text = await new Response(f).text(); fileInput.value = '';
    pending = parseFile(text);
    if (pending) { var old = $('.page .err'); if (old) old.remove(); return loginSheet(); }
    var m = 'Đây không phải file dữ liệu danh bạ. Hãy chọn đúng file du-lieu-danhba.json.';
    if (db || vault) toast(m); else welcome(m);
  });
  function savePrefs() { return store('readwrite', function (s) { return s.put(prefs, 'prefs'); }).catch(function () { toast('Không lưu được cài đặt'); }); }
  function applySize() { document.documentElement.dataset.size = prefs.size; document.documentElement.style.setProperty('--z', { m: 1, l: 1.15, xl: 1.3 }[prefs.size] || 1); }

  function installPage() {
    app.innerHTML = '<div class="page"><img src="icon-192.png" alt=""><h1>Cài Danh bạ vào iPhone</h1><p>Làm một lần, sau đó mở như mọi ứng dụng khác, không cần mạng.</p><div class="card">' + STEPS + '</div></div>';
  }

  /* ---------- Điều hướng: dùng lịch sử trình duyệt để vuốt cạnh trái là quay lại ----------
     v: màn hình, id: đơn vị, p: cán bộ đang xem, set: bảng cài đặt, t: tab đang chọn, d: số bước tính từ màn hình gốc */
  var shown = null, nextTab = null;
  function cur() { return history.state || { v: 'units', d: 0 }; }
  function viewKey(s) { return s.v === 'unit' ? 'u' + s.id : s.v; }
  function render() {
    if (!db) { shown = null; if (!pending) closeLayer(); return vault ? lockPage() : welcome(); }
    var s = cur();
    if (nextTab) { s = { v: nextTab, d: 0 }; nextTab = null; history.replaceState(s, ''); }
    if (!/^(units|people|settings|unit)$/.test(s.v) || s.v === 'unit' && !units[s.id] || s.p && !people[s.p]) { s = { v: 'units', d: 0 }; history.replaceState(s, ''); }
    var k = viewKey(s), view = views[k] = views[k] || { q: '', page: 1, y: 0 };
    if (shown !== k) {
      if (s.v === 'unit') unitPage(s); else if (s.v === 'settings') settingsPage(); else searchPage(s);
      shown = k; window.scrollTo(0, view.y);
    }
    if (s.p) personSheet(s.p, s.v === 'unit'); else if (s.set) settingSheet(s.set); else closeLayer();
  }
  function remember() { var v = views[shown]; if (v) v.y = window.pageYOffset; }
  function go(s, replace) {
    var c = cur(); remember();
    if (s.v === 'unit' && !s.p) delete views['u' + s.id];
    s.t = c.t || (c.v === 'unit' ? 'units' : c.v); s.d = (c.d || 0) + (replace ? 0 : 1);
    history[replace ? 'replaceState' : 'pushState'](s, ''); render();
  }
  function goTab(tab) {
    var c = cur(); remember();
    if (c.v === tab && !c.d) return window.scrollTo(0, 0);
    nextTab = tab;
    if (c.d) history.go(-c.d); else render();
  }
  // Màn hình đầu tiên sau khi mở ứng dụng hoặc đăng nhập
  function openFirst() {
    views = {}; shown = null; history.replaceState({ v: 'units', d: 0 }, '');
    if (units[prefs.unit]) history.pushState({ v: 'unit', id: prefs.unit, t: 'units', d: 1 }, '');
    render();
  }
  function turnPage(n) { views[shown].page = n; refresh(); window.scrollTo(0, 0); }
  window.addEventListener('popstate', render);
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  document.addEventListener('change', function (e) { if (e.target.id === 'page') turnPage(+e.target.value); });

  document.addEventListener('click', async function (e) {
    var t = e.target, el = function (a) { return t.closest('[data-' + a + ']'); }, c = cur(), x;
    if (t.classList.contains('shade')) { if (pending) { pending = null; closeLayer(); } else history.back(); return; }
    if ((x = el('person'))) return go({ v: c.v, id: c.id, p: +x.dataset.person });
    if ((x = el('unit'))) return go({ v: 'unit', id: +x.dataset.unit });
    if ((x = el('goto'))) return go({ v: 'unit', id: +x.dataset.goto }, true);
    if ((x = el('tab'))) return goTab(x.dataset.tab);
    if ((x = el('page'))) return turnPage(+x.dataset.page);
    if ((x = el('set'))) return go({ v: 'settings', set: x.dataset.set });
    if (el('back')) return history.back();
    if (el('pick')) return fileInput.click();
    if (el('cancel')) { pending = null; return closeLayer(); }
    if ((x = el('default'))) { prefs.unit = +x.dataset.default; await savePrefs(); shown = null; return history.back(); }
    if ((x = el('size-pick'))) { prefs.size = x.dataset.sizePick; applySize(); savePrefs(); remember(); settingsPage(); return window.scrollTo(0, views.settings.y); }
    if ((x = el('copy'))) {
      try { if (NATIVE) NATIVE.copy(x.dataset.copy); else await navigator.clipboard.writeText(x.dataset.copy); toast('Đã sao chép ' + x.dataset.copy); } catch (err) { toast('Không sao chép được'); }
      return;
    }
    if (el('logout')) {
      // Bản cũ chưa lưu kèm file mã hóa: đăng xuất xong phải chọn lại file
      if (!confirm(vault ? 'Đăng xuất và khóa danh bạ?' : 'Đăng xuất? Lần sau bạn cần chọn lại file dữ liệu để đăng nhập.')) return;
      await store('readwrite', function (s) { return s.delete('data'); });
      return forget();
    }
    if (el('wipe') && confirm('Xóa toàn bộ danh bạ khỏi điện thoại này? Muốn dùng lại phải nhập file dữ liệu.')) {
      prefs.unit = 0; prefs.account = ''; vault = null;
      await store('readwrite', function (s) { s.delete('file'); s.put(prefs, 'prefs'); return s.delete('data'); });
      forget();
    }
  });
  function forget() { db = null; units = {}; teams = {}; people = {}; views = {}; history.replaceState({ v: 'units', d: 0 }, ''); render(); window.scrollTo(0, 0); }
  // Cuộn danh sách thì ẩn bàn phím
  document.addEventListener('touchmove', function (e) { var a = document.activeElement; if (a && a.id === 'q' && e.target !== a) a.blur(); }, { passive: true });

  /* ---------- Khởi động ---------- */
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent), installed = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  async function start() {
    var get = function (k) { return store('readonly', function (s) { return s.get(k); }).catch(function () {}); };
    var saved = await Promise.all([get('data'), get('file'), get('prefs')]);
    if (saved[2]) prefs = Object.assign(prefs, saved[2]);
    vault = saved[1] || null; applySize();
    if (saved[0]) { setData(saved[0]); openFirst(); } else { history.replaceState({ v: 'units', d: 0 }, ''); render(); }
  }
  if (NATIVE) {
    // Phím Quay lại của Android: trả về true nếu ứng dụng tự xử lý, false thì thoát ra màn hình chính
    window.androidBack = function () {
      if (pending) { pending = null; closeLayer(); return true; }
      if (db && cur().d > 0) { history.back(); return true; }
      return false;
    };
    // Bàn phím mở thì ẩn thanh 3 mục, giống iPhone (bàn phím che lên thanh này)
    var fullHeight = window.innerHeight, lastWidth = window.innerWidth;
    window.addEventListener('resize', function () {
      if (window.innerWidth !== lastWidth) { lastWidth = window.innerWidth; fullHeight = 0; }
      fullHeight = Math.max(fullHeight, window.innerHeight);
      document.documentElement.classList.toggle('typing', fullHeight - window.innerHeight > 150);
    });
    offlineReady = true;   // mọi file đã nằm sẵn trong APK
    start();
    return;
  }
  if (!window.isSecureContext || !('serviceWorker' in navigator)) {
    app.innerHTML = '<div class="page"><img src="icon-192.png" alt=""><h1>Chưa cài được từ địa chỉ này</h1><p>iPhone chỉ cho cài ứng dụng từ địa chỉ bắt đầu bằng https://. Hãy mở đúng địa chỉ đó bằng Safari, không dùng chế độ duyệt riêng tư.</p></div>';
    return;
  }
  navigator.serviceWorker.register('sw.js').then(function () { return navigator.serviceWorker.ready; }).then(function () {
    offlineReady = true; var r = $('#ready'); if (r) r.textContent = readyText();
    if (shown === 'settings') { remember(); settingsPage(); window.scrollTo(0, views.settings.y); }
  }).catch(function () {});
  if (ios && !installed) installPage(); else start();
})();
