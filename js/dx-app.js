/* =========================================================================
 * SAPE-Dx :: 진단 엔진 + UI
 * -------------------------------------------------------------------------
 * 저장: localStorage('sapeDx.v1') — 브라우저에만 저장(서버 전송 없음)
 * 채점: 파트별 가중 정규화 → 100점 환산, '해당없음'은 분모에서 제외
 * 별도로 "원칙 위반 플래그"를 점수와 독립적으로 산출한다.
 * ========================================================================= */
(function () {
  'use strict';

  const D = window.SAPE_DX;
  const KEY = 'sapeDx.v1';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));

  /* ---------------- 상태 ---------------- */
  const empty = () => ({ profile: {}, answers: {}, gates: {}, evidence: {}, memo: {}, naReason: {}, history: [] });
  let state = empty();

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state = Object.assign(empty(), parsed, {
          profile: parsed.profile || {},
          answers: parsed.answers || {},
          gates: parsed.gates || {},
          evidence: parsed.evidence || {},
          memo: parsed.memo || {},
          naReason: parsed.naReason || {},
          history: parsed.history || []
        });
      }
    } catch (e) {
      console.warn('[SAPE-Dx] 저장된 진단을 읽지 못했습니다.', e);
      state = empty();
    }
  }

  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(KEY, JSON.stringify(state));
      } catch (e) {
        console.warn('[SAPE-Dx] 저장 실패', e);
      }
    }, 220);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* =======================================================================
   * 채점
   * ===================================================================== */
  function computeResult() {
    const parts = D.PARTS.map(p => {
      const qs = D.QUESTIONS.filter(q => q.part === p.key);
      let max = 0, earned = 0, answered = 0, naCount = 0;
      qs.forEach(q => {
        const a = state.answers[q.id];
        if (!a) return;
        answered++;
        if (a === 'na') { naCount++; return; }
        const sc = D.SCALE.find(s => s.v === a);
        max += q.weight;
        earned += q.weight * (sc ? sc.ratio : 0);
      });
      const pct = max > 0 ? Math.round((earned / max) * 1000) / 10 : null;
      return { key: p.key, name: p.name, law: p.law, points: p.points, pct, earned, max, answered, total: qs.length, naCount };
    });

    // 전체 점수: 응답이 있는 파트만 가중 정규화
    const active = parts.filter(p => p.pct !== null);
    const ptsAvail = active.reduce((s, p) => s + p.points, 0);
    let overall = null;
    if (ptsAvail > 0) {
      overall = active.reduce((s, p) => s + p.pct * p.points, 0) / ptsAvail;
      overall = Math.round(overall * 10) / 10;
    }

    const answeredCount = D.QUESTIONS.filter(q => state.answers[q.id]).length;
    const completion = Math.round((answeredCount / D.QUESTIONS.length) * 1000) / 10;

    const grade = overall === null ? null : (D.GRADES.find(g => overall >= g.min) || D.GRADES[D.GRADES.length - 1]);

    /* --- 플래그 --- */
    const flags = [];
    const gate = state.gates['B1-G'] || {};
    const riskTotal = Number(gate.total || 0);
    const riskDone = Number(gate.done || 0);
    const riskMissing = riskTotal > 0 ? Math.max(0, riskTotal - riskDone) : 0;

    const fatalQs = D.QUESTIONS.filter(q => q.criticality === 'fatal');
    const fatalMiss = fatalQs.filter(q => state.answers[q.id] === 'no' || state.answers[q.id] === 'partial');

    if (fatalMiss.length || (riskTotal > 0 && riskMissing > 0)) {
      flags.push({ key: 'fatal', label: '원칙 위반', tone: 'bad',
        detail: fatalMiss.length ? fatalMiss.map(q => q.id + ' ' + q.title).join(' / ') : '위험성평가 미실시 사업장 ' + riskMissing + '개소' });
    }
    if (['no', 'partial'].indexOf(state.answers['C3']) >= 0) {
      flags.push({ key: 'cycle', label: '주기 누락', tone: 'bad', detail: 'C3 반기 점검 주기·일정 체계 미비' });
    }
    const noActionQs = D.QUESTIONS.filter(q => q.part === 'B' && state.answers[q.id] === 'no');
    if (['no', 'partial'].indexOf(state.answers['C4']) >= 0 || noActionQs.length) {
      flags.push({ key: 'noAction', label: '조치 미완결', tone: 'warn',
        detail: ['C4'].concat(noActionQs.map(q => q.id)).join(', ') + ' 항목의 보고·조치 미완결' });
    }
    const naCount = D.QUESTIONS.filter(q => state.answers[q.id] === 'na').length;
    if (answeredCount >= 6 && naCount / answeredCount >= 0.25) {
      flags.push({ key: 'naOver', label: '판단유보 과다', tone: 'warn',
        detail: '해당없음 ' + naCount + '건 / 응답 ' + answeredCount + '건 (' + Math.round((naCount / answeredCount) * 100) + '%)' });
    }
    const yesNoEvidence = D.QUESTIONS.filter(q => state.answers[q.id] === 'yes' && !state.evidence[q.id]);
    if (yesNoEvidence.length) {
      flags.push({ key: 'noEvidence', label: '증빙 미확인', tone: 'warn',
        detail: yesNoEvidence.map(q => q.id).join(', ') + ' — 이행 응답 중 증빙 미확인 ' + yesNoEvidence.length + '건' });
    }

    /* --- 취약 항목 --- */
    const gaps = D.QUESTIONS
      .filter(q => ['no', 'partial'].indexOf(state.answers[q.id]) >= 0)
      .map(q => ({
        id: q.id, title: q.title, part: q.part, weight: q.weight,
        level: state.answers[q.id] === 'no' ? '미이행' : '부분이행',
        fatal: q.criticality === 'fatal', fix: q.fix, ref: q.ref
      }))
      .sort((a, b) => (b.fatal - a.fatal) || (b.weight - a.weight));

    /* --- 미응답 중대 항목 --- */
    const criticalUnanswered = D.QUESTIONS.filter(q => q.criticality !== 'normal' && !state.answers[q.id]);

    return { parts, overall, grade, completion, flags, gaps, criticalUnanswered, riskTotal, riskDone, riskMissing, answeredCount, naCount, yesNoEvidence };
  }

  /* =======================================================================
   * 리포트 텍스트 생성
   * ===================================================================== */
  function buildReport(r) {
    const p = state.profile;
    const L = [];
    const line = (s) => L.push(s == null ? '' : s);
    const today = new Date();
    const dfmt = d => d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0');

    line('# 중대재해처벌법 안전·보건 확보의무 이행 자율진단 결과');
    line('진단일: ' + dfmt(today));
    line('');
    line('## 1. 사업장 개요');
    line('- 사업장명: ' + (p.siteName || '(미입력)'));
    line('- 업종: ' + (p.industry || '(미입력)') + ' / 상시근로자: ' + (p.workers || '(미입력)') + '명');
    line('- 사무직 전용 사업장 여부: ' + (p.officeOnly || '(미입력)'));
    line('- 경영책임자: ' + (p.ceo || '(미입력)') + ' / 담당자: ' + (p.manager || '(미입력)'));
    line('- 진단 범위 회차: ' + (p.period || '(미입력)'));
    line('   경영책임자 안전·보건 확보의무 이행 자율점검표 1장의 "주요 개선사항"에 그대로 옮길 수 있는 항목은 본 진단서 §4와 §6입니다.');
    line('');
    line('## 2. 종합 결과');
    line('- 종합 점수: ' + (r.overall === null ? '산출 불가(미응답)' : r.overall + ' / 100'));
    line('- 종합 등급: ' + (r.grade ? r.grade.g + ' (' + r.grade.label + ')' : '-'));
    line('- 응답 완료율: ' + r.completion + '% (' + r.answeredCount + '/' + D.QUESTIONS.length + '문항)');
    if (r.grade) line('- 총평: ' + r.grade.desc);
    line('');
    line('## 3. 파트별 결과');
    r.parts.forEach(pt => {
      const pct = pt.pct === null ? '미응답' : pt.pct + '%';
      line('- [' + pt.key + '] ' + pt.name + ' — ' + pct + ' (가중 ' + pt.points + '점 / 응답 ' + pt.answered + '/' + pt.total + (pt.naCount ? ', 해당없음 ' + pt.naCount : '') + ')');
      line('    근거: ' + pt.law);
    });
    line('');
    line('## 4. 원칙 위반·중대 플래그');
    if (!r.flags.length) line('- 확인된 플래그 없음');
    r.flags.forEach(f => line('- [' + f.label + '] ' + f.detail));
    if (r.riskTotal > 0) {
      line('- 위험성평가 실시 현황: 대상 ' + r.riskTotal + '개소 / 실시 ' + r.riskDone + '개소' + (r.riskMissing ? ' → 미실시 ' + r.riskMissing + '개소' : ''));
    }
    line('');
    line('## 5. 취약 항목 (우선순위)');
    if (!r.gaps.length) {
      line('- 취약 항목 없음');
    } else {
      r.gaps.forEach((g, i) => {
        line((i + 1) + ') [' + g.id + '] ' + g.title + ' — ' + g.level + (g.fatal ? ' / 원칙 위반 항목' : '') + ' (가중치 ' + g.weight + ')');
        line('    근거: ' + g.ref);
        line('    개선: ' + g.fix);
      });
    }
    line('');
    line('## 6. 필요한 조치 (개선계획 초안)');
    if (!r.gaps.length) {
      line('- 즉시 조치 필요 항목 없음. 차기 반기 점검 일정을 확정하십시오.');
    } else {
      r.gaps.slice(0, 6).forEach((g, i) => {
        line((i + 1) + '. ' + g.id + ' ' + g.title + ' — 담당: (지정) / 기한: (지정) / 확인: 반기 점검 시 증빙 첨부');
      });
    }
    if (r.criticalUnanswered.length) {
      line('');
      line('## 7. 진단 신뢰도 보완 필요');
      line('- 미응답 중대 항목: ' + r.criticalUnanswered.map(q => q.id).join(', '));
    }
    line('');
    line('---');
    line('※ 본 진단은 자율점검 보조자료이며 법률 자문이 아닙니다. 조문·해석은 개정 여부를 확인하십시오.');
    return L.join('\n');
  }

  /* =======================================================================
   * 렌더링
   * ===================================================================== */
  function renderSide() {
    const nav = $('#dxNav');
    if (!nav) return;
    nav.innerHTML = D.PARTS.map(p => {
      const qs = D.QUESTIONS.filter(q => q.part === p.key);
      const done = qs.filter(q => state.answers[q.id]).length;
      return '<a href="#part-' + p.key + '" data-part="' + p.key + '">' +
        '<b>' + p.key + ' · ' + esc(p.name) + '</b>' +
        '<span class="n">' + done + '/' + qs.length + '</span></a>';
    }).join('') +
      '<a href="#profile" data-part="profile"><b>사업장 개요</b><span class="n">1</span></a>' +
      '<a href="#result" data-part="result"><b>진단 결과</b><span class="n">→</span></a>';
  }

  function renderProfile() {
    const form = $('#profileForm');
    if (!form) return;
    const fields = [
      { k: 'siteName', l: '사업장명', t: 'text', ph: '예: ○○테크 본사', full: false },
      { k: 'industry', l: '업종', t: 'text', ph: '예: 소프트웨어 개발·IT 서비스', full: false },
      { k: 'workers', l: '상시근로자 수', t: 'number', ph: '예: 120', full: false },
      { k: 'ceo', l: '경영책임자', t: 'text', ph: '대표이사 성명', full: false },
      { k: 'manager', l: '안전보건 담당자', t: 'text', ph: '성명 / 직책', full: false },
      { k: 'period', l: '진단 대상 회차', t: 'select', options: ['2025년 상반기 점검', '2025년 하반기 점검', '2026년 상반기 점검', '2026년 하반기 점검', '최초 점검(제도 도입 후)'], full: false },
      { k: 'officeOnly', l: '사무직 전용 사업장 여부', t: 'select', options: ['해당(사무직 종사 근로자만 사용)', '일부 현장직 포함', '판단 유보(검토 필요)'], full: false },
      { k: 'note', l: '진단 배경 메모', t: 'textarea', ph: '예: 2026년 상반기 점검 대비 자체 진단. 위험성평가는 2025년 11월 실시.', full: true }
    ];
    form.innerHTML = fields.map(f => {
      const v = state.profile[f.k] || '';
      const label = '<label for="pf-' + f.k + '">' + esc(f.l) + '</label>';
      let input;
      if (f.t === 'textarea') {
        input = '<textarea id="pf-' + f.k + '" data-pf="' + f.k + '" rows="2" placeholder="' + esc(f.ph || '') + '">' + esc(v) + '</textarea>';
      } else if (f.t === 'select') {
        input = '<select id="pf-' + f.k + '" data-pf="' + f.k + '">' +
          '<option value="">선택하세요</option>' +
          f.options.map(o => '<option value="' + esc(o) + '"' + (v === o ? ' selected' : '') + '>' + esc(o) + '</option>').join('') +
          '</select>';
      } else {
        input = '<input type="' + f.t + '" id="pf-' + f.k + '" data-pf="' + f.k + '" value="' + esc(v) + '" placeholder="' + esc(f.ph || '') + '">';
      }
      return '<div class="field' + (f.full ? ' field--full' : '') + '">' + label + input + '</div>';
    }).join('');
  }

  function qHtml(q) {
    const a = state.answers[q.id];
    const scale = D.SCALE.filter(s => q.naAllowed || s.v !== 'na');
    const seg = scale.map(s =>
      '<label><input type="radio" name="q-' + q.id + '" value="' + s.v + '" data-q="' + q.id + '"' + (a === s.v ? ' checked' : '') + '>' +
      '<span title="' + esc(s.hint) + '">' + esc(s.label) + '</span></label>'
    ).join('');

    const critLabel = q.criticality === 'fatal'
      ? '<span class="badge badge--bad">원칙 위반 항목</span>'
      : q.criticality === 'major' ? '<span class="badge badge--warn">중요</span>' : '';

    const gateHtml = q.gate ? (function () {
      const g = state.gates[q.gate.id] || {};
      return '<div class="q__box q__gate"><h5>' + esc(q.gate.label) + '</h5>' +
        '<p style="font-size:.8rem;color:var(--ink-3);margin:.1rem 0 .5rem">' + esc(q.gate.help) + '</p>' +
        '<div style="display:flex;gap:.6rem;flex-wrap:wrap;align-items:flex-end">' +
        '<div class="field" style="width:120px"><label style="font-size:.75rem">대상 사업장 수</label>' +
        '<input type="number" min="0" max="9999" data-gate="' + q.gate.id + '" data-gate-f="total" value="' + esc(g.total || '') + '"></div>' +
        '<div class="field" style="width:120px"><label style="font-size:.75rem">실시 사업장 수</label>' +
        '<input type="number" min="0" max="9999" data-gate="' + q.gate.id + '" data-gate-f="done" value="' + esc(g.done || '') + '"></div>' +
        '<div class="field" style="flex:1;min-width:180px"><label style="font-size:.75rem">미실시 사유·상태</label>' +
        '<input type="text" placeholder="예: 지사 1개소 12월 실시 예정" data-gate="' + q.gate.id + '" data-gate-f="memo" value="' + esc(g.memo || '') + '"></div>' +
        '</div><p class="gate-msg" style="font-size:.78rem;margin:.5rem 0 0"></p></div>';
    })() : '';

    return '<article class="q" id="q-' + q.id + '">' +
      '<div class="q__top"><div><h4 class="q__title"><span class="q__id">' + q.id + '</span>' + esc(q.title) +
      '</h4><div class="q__law">' + esc(q.ref) + ' · 가중치 ' + q.weight + '</div></div>' +
      '<div style="display:flex;gap:.3rem;flex-wrap:wrap">' + critLabel +
      '<span class="chip">' + (q.part === 'B' ? '반기 점검' : q.part === 'A' ? '체계 구축' : '사무직·인프라') + '</span></div></div>' +
      '<div class="q__body">' +
      '<p class="q__intent">' + esc(q.intent) + '</p>' +
      '<div class="seg">' + seg + '</div>' +
      gateHtml +
      '<div class="q__grid">' +
      '<div class="q__box"><h5>판정 기준</h5><ul>' + q.criteria.map(c => '<li>' + esc(c) + '</li>').join('') + '</ul></div>' +
      '<div class="q__box q__box--ev"><h5>필요 증빙</h5><ul>' + q.evidence.map(c => '<li>' + esc(c) + '</li>').join('') + '</ul>' +
      '<p style="font-size:.76rem;color:var(--warn);margin:.5rem 0 0"><b>미이행 시 영향</b> ' + esc(q.risk) + '</p></div>' +
      '</div>' +
      '<p style="font-size:.8rem;color:var(--ink-3);margin:.6rem 0 .2rem"><b style="color:var(--ink)">사무직 사업장 유의</b> ' + esc(q.officeNote) + '</p>' +
      '<details style="margin-top:.35rem"><summary style="cursor:pointer;font-size:.8rem;font-weight:700;color:var(--blue)">권장 개선안 보기</summary>' +
      '<p style="font-size:.82rem;margin:.4rem 0 0">' + esc(q.fix) + '</p></details>' +
      '<div class="q__extra">' +
      '<div class="evcheck"><input type="checkbox" id="ev-' + q.id + '" data-ev="' + q.id + '"' + (state.evidence[q.id] ? ' checked' : '') + '>' +
      '<label for="ev-' + q.id + '">증빙자료를 실제로 확인했다 (이행 판정 근거 확보)</label></div>' +
      '<textarea class="q__memo" data-memo="' + q.id + '" rows="2" placeholder="점검 소견·증빙 위치 기재 (예: 2025.11 위험성평가 결과보고서 결재본 보관)">' + esc(state.memo[q.id] || '') + '</textarea>' +
      (q.naAllowed ? '<input class="q__na-reason" type="text" data-na="' + q.id + '" placeholder="해당없음 사유(필수) — 예: 사무직 전용 사업장으로 선임 대상 아님" value="' + esc(state.naReason[q.id] || '') + '"' + (a === 'na' ? '' : ' hidden') + '>' : '') +
      '</div></div></article>';
  }

  function renderSections() {
    const host = $('#dxSections');
    if (!host) return;
    host.innerHTML = D.PARTS.map(p => {
      const qs = D.QUESTIONS.filter(q => q.part === p.key);
      return '<section class="dx-sec" id="part-' + p.key + '">' +
        '<div class="dx-sec__head">' +
        '<span class="eyebrow">Part ' + p.key + ' · ' + esc(p.law) + '</span>' +
        '<h2>' + esc(p.name) + ' <span class="badge badge--info">가중 ' + p.points + '점</span></h2>' +
        '<p>' + esc(p.desc) + '</p></div>' +
        '<div class="dx-sec__body" data-part-body="' + p.key + '">' + qs.map(qHtml).join('') + '</div>' +
        '</section>';
    }).join('');
  }

  function updateProgress() {
    const r = computeResult();
    const bar = $('#pbar'); const lbl = $('#pLabel'); const stat = $('#pStats');
    if (bar) bar.style.width = r.completion + '%';
    if (lbl) lbl.textContent = r.completion + '%';
    if (stat) {
      stat.innerHTML = '<span>응답 <b>' + r.answeredCount + '</b>/' + D.QUESTIONS.length + '</span>' +
        '<span>이행 <b>' + D.QUESTIONS.filter(q => state.answers[q.id] === 'yes').length + '</b></span>' +
        '<span>부분이행 <b>' + D.QUESTIONS.filter(q => state.answers[q.id] === 'partial').length + '</b></span>' +
        '<span>미이행 <b>' + D.QUESTIONS.filter(q => state.answers[q.id] === 'no').length + '</b></span>' +
        '<span>해당없음 <b>' + r.naCount + '</b></span>';
    }
    renderSide();
  }

  function gateMessage() {
    const g = state.gates['B1-G'] || {};
    const t = Number(g.total || 0), d = Number(g.done || 0);
    $$('.gate-msg').forEach(el => {
      if (!t) { el.innerHTML = '<span style="color:var(--ink-3)">대상 사업장 수를 입력하면 누락 여부를 자동 판정합니다.</span>'; return; }
      if (d > t) { el.innerHTML = '<b style="color:var(--bad)">실시 수가 대상 수보다 많습니다. 입력값을 확인하세요.</b>'; return; }
      const miss = t - d;
      el.innerHTML = miss > 0
        ? '<b style="color:var(--bad)">미실시 ' + miss + '개소 → 원칙 위반 플래그가 부여됩니다.</b> 반기 점검표에 사유와 실시 예정일을 함께 기재하십시오.'
        : '<b style="color:var(--ok)">누락 없음(' + d + '/' + t + ').</b> 결과보고 기록 여부까지 확인하세요.';
    });
  }

  /* ---------------- 결과 패널 ---------------- */
  function renderResult() {
    const r = computeResult();
    const host = $('#resultBody');
    if (!host) return;

    if (r.overall === null) {
      host.innerHTML = '<div class="note">아직 응답이 없습니다. 위 문항에서 판정을 선택하면 결과가 자동 산출됩니다.</div>';
      return;
    }

    const grade = r.grade;
    const gradeCls = 'res-grade res-grade--' + grade.g;
    const flagHtml = r.flags.length
      ? r.flags.map(f => '<span class="badge badge--' + f.tone + '">' + esc(f.label) + '</span>').join('')
      : '<span class="badge">원칙 위반·주기 누락 없음</span>';

    const axisHtml = r.parts.map(p => {
      const w = p.pct === null ? 0 : p.pct;
      return '<div class="axis__row"><b>' + p.key + '. ' + esc(p.name) + '</b>' +
        '<div class="axis__bar"><i style="width:' + w + '%"></i></div>' +
        '<em>' + (p.pct === null ? '—' : p.pct + '%') + '</em></div>';
    }).join('');

    const gapHtml = r.gaps.length ? r.gaps.map(g =>
      '<div class="gap-item"><div class="gap-item__id">' + g.id + '</div>' +
      '<div><b>' + esc(g.title) + '</b><span style="font-size:.78rem;color:var(--ink-3)">' + esc(g.ref) + '</span></div>' +
      '<span class="badge badge--' + (g.level === '미이행' ? 'bad' : 'warn') + '">' + g.level + '</span></div>'
    ).join('') : '<p style="font-size:.86rem;color:var(--ok);margin:0">취약 항목이 확인되지 않았습니다.</p>';

    const criticalHtml = r.criticalUnanswered.length
      ? '<div class="note note--gold" style="margin-top:.8rem"><b>진단 신뢰도</b> 중대 항목 ' + r.criticalUnanswered.length + '개(' +
      r.criticalUnanswered.map(q => q.id).join(', ') + ')가 미응답입니다. 이 항목이 채워지면 등급이 달라질 수 있습니다.</div>'
      : '';

    host.innerHTML =
      '<div class="res-hero">' +
      '<div class="res-score">' +
      '<div class="' + gradeCls + '">' + grade.g + '</div>' +
      '<div><div class="res-score__num">' + r.overall + '<small> / 100</small></div>' +
      '<div class="res-score__lbl">' + esc(grade.label) + ' · 응답 완료율 ' + r.completion + '%</div></div>' +
      '</div>' +
      '<p style="margin:1rem 0 0">' + esc(grade.desc) + '</p>' +
      '<div class="res-flags">' + flagHtml + '</div>' +
      '</div>' +

      '<div class="grid grid-2 res-cols" style="margin-top:1rem">' +
      '<div class="card card--flat"><h4 style="margin-bottom:.9rem">파트별 이행률</h4><div class="axis">' + axisHtml + '</div></div>' +
      '<div class="card card--flat"><h4 style="margin-bottom:.7rem">우선 보완 항목</h4><div class="gap-list">' + gapHtml + '</div></div>' +
      '</div>' + criticalHtml +

      '<div class="card card--flat" style="margin-top:1rem">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap;margin-bottom:.6rem">' +
      '<h4 style="margin:0">자율점검표 붙임용 요약 — 복사해서 3. 주요 개선사항에 사용</h4>' +
      '<div class="toolbar"><button class="btn btn--line btn--sm" id="btnCopy">요약 복사</button>' +
      '<button class="btn btn--line btn--sm" id="btnDownload">진단서 내려받기(.md)</button></div></div>' +
      '<pre class="res-report" id="reportText">' + esc(buildReport(r)) + '</pre>' +
      '</div>';

    const copy = $('#btnCopy');
    if (copy) copy.addEventListener('click', () => copyText(buildReport(r), copy));
    const dl = $('#btnDownload');
    if (dl) dl.addEventListener('click', () => downloadText(buildReport(r)));
    gateMessage();
  }

  function copyText(text, btn) {
    const done = () => {
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = '복사됨 ✓';
      setTimeout(() => { btn.textContent = old; }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallback());
    } else { fallback(); }
    function fallback() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { console.warn(e); }
      document.body.removeChild(ta);
    }
  }

  function downloadText(text) {
    const p = state.profile;
    const name = (p.siteName || 'SAPE-Dx') + '_안전보건_자율진단_' + new Date().toISOString().slice(0, 10) + '.md';
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  function renderHistory() {
    const host = $('#historyBody');
    if (!host) return;
    if (!state.history.length) {
      host.innerHTML = '<p style="font-size:.84rem;color:var(--ink-3);margin:0">저장된 진단 이력이 없습니다. 결과 산출 후 "이번 진단 저장"을 누르면 반기별 추이가 쌓입니다.</p>';
      return;
    }
    host.innerHTML = '<div class="table-wrap"><table class="tbl tbl--sm"><thead><tr>' +
      '<th>회차</th><th>일시</th><th>점수</th><th>등급</th><th>A</th><th>B</th><th>C</th><th>플래그</th><th></th></tr></thead><tbody>' +
      state.history.slice().reverse().map((h, i) => '<tr>' +
        '<td class="cell-h">' + esc(h.period || '-') + '</td>' +
        '<td>' + esc((h.at || '').slice(0, 10)) + '</td>' +
        '<td><b>' + esc(h.overall) + '</b></td>' +
        '<td>' + esc(h.grade) + '</td>' +
        '<td>' + esc(h.parts.A) + '</td><td>' + esc(h.parts.B) + '</td><td>' + esc(h.parts.C) + '</td>' +
        '<td>' + esc((h.flags || []).join(', ') || '-') + '</td>' +
        '<td><button class="btn btn--line btn--sm" data-del="' + (state.history.length - 1 - i) + '">삭제</button></td>' +
        '</tr>').join('') + '</tbody></table></div>';
    $$('[data-del]', host).forEach(b => b.addEventListener('click', () => {
      state.history.splice(Number(b.dataset.del), 1);
      persist(); renderHistory();
    }));
  }

  function saveSnapshot() {
    const r = computeResult();
    if (r.overall === null) { alert('응답 후 저장할 수 있습니다.'); return; }
    const parts = {};
    r.parts.forEach(p => { parts[p.key] = p.pct === null ? '—' : p.pct; });
    state.history.push({
      at: new Date().toISOString(),
      period: state.profile.period || '(회차 미입력)',
      overall: r.overall,
      grade: r.grade.g,
      parts,
      flags: r.flags.map(f => f.label)
    });
    persist();
    renderHistory();
    const btn = $('#btnSaveHist');
    if (btn) { const o = btn.textContent; btn.textContent = '저장됨 ✓'; setTimeout(() => { btn.textContent = o; }, 1500); }
  }

  /* ---------------- 이벤트 ---------------- */
  function bind() {
    const root = $('#dxSections');

    document.addEventListener('change', e => {
      const t = e.target;
      if (t.matches('.seg input[type="radio"]')) {
        state.answers[t.dataset.q] = t.value;
        const q = D.QUESTIONS.find(x => x.id === t.dataset.q);
        const naInput = document.querySelector('[data-na="' + t.dataset.q + '"]');
        if (naInput) naInput.hidden = (t.value !== 'na');
        persist(); updateProgress();
        if (q && q.part === 'B') renderResult();
      }
      if (t.matches('[data-ev]')) { state.evidence[t.dataset.ev] = t.checked; persist(); }
      if (t.matches('[data-gate]')) {
        const g = state.gates[t.dataset.gate] || {};
        g[t.dataset.gateF] = t.value;
        state.gates[t.dataset.gate] = g;
        persist(); gateMessage(); updateProgress();
      }
      if (t.matches('[data-pf]')) { state.profile[t.dataset.pf] = t.value; persist(); }
    });

    document.addEventListener('input', e => {
      const t = e.target;
      if (t.matches('[data-memo]')) { state.memo[t.dataset.memo] = t.value; persist(); }
      if (t.matches('[data-na]')) { state.naReason[t.dataset.na] = t.value; persist(); }
      if (t.matches('[data-gate]')) {
        const g = state.gates[t.dataset.gate] || {};
        g[t.dataset.gateF] = t.value;
        state.gates[t.dataset.gate] = g;
        persist(); gateMessage();
      }
    });

    const reload = $$('[data-action="reload"]');
    reload.forEach(b => b.addEventListener('click', () => { renderSections(); updateProgress(); renderResult(); gateMessage(); }));

    const reset = $('#btnReset');
    if (reset) reset.addEventListener('click', () => {
      if (!confirm('이 브라우저에 저장된 진단 응답을 모두 초기화합니다. 계속할까요?')) return;
      state = empty();
      try { localStorage.removeItem(KEY); } catch (e) { console.warn(e); }
      renderProfile(); renderSections(); updateProgress(); renderResult(); renderHistory(); gateMessage();
    });

    const saveHist = $('#btnSaveHist');
    if (saveHist) saveHist.addEventListener('click', saveSnapshot);

    const demoBtn = $('#btnDemo');
    if (demoBtn) demoBtn.addEventListener('click', fillDemo);

    const print = $('#btnPrint');
    if (print) print.addEventListener('click', () => window.print());

    // 결과 탭 이동
    const gotoRes = $('#btnGotoResult');
    if (gotoRes) gotoRes.addEventListener('click', () => {
      renderResult();
      const el = $('#result');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    // 스크롤 스파이
    const links = $$('#dxNav a');
    if ('IntersectionObserver' in window && links.length) {
      const obs = new IntersectionObserver(entries => {
        entries.forEach(en => {
          if (en.isIntersecting) {
            const id = en.target.id.replace('part-', '');
            links.forEach(a => a.classList.toggle('is-active', a.dataset.part === id));
          }
        });
      }, { rootMargin: '-96px 0px -70% 0px', threshold: 0 });
      ['profile', 'result'].forEach(id => { const el = document.getElementById(id); if (el) obs.observe(el); });
      $$('[data-part-body]').forEach(el => obs.observe(el.closest('section')));
    }
  }

  /* ---------------- 데모 채우기 ---------------- */
  const DEMO = {
    profile: {
      siteName: '(주)한빛테크 본사', industry: '소프트웨어 개발·IT 서비스',
      workers: '180', ceo: '김○○ 대표이사', manager: '이○○ / 안전보건 총괄',
      period: '2026년 상반기 점검',
      officeOnly: '해당(사무직 종사 근로자만 사용)',
      note: '청소·경비 용역 상주 6명 포함. 일부 인원 서버실 상주.'
    },
    answers: {
      A1: 'yes', A2: 'partial', A3: 'no', A4: 'partial', A5: 'partial',
      A6: 'yes', A7: 'yes', A8: 'partial', A9: 'no',
      B1: 'no', B2: 'partial', B3: 'yes', B4: 'partial', B5: 'na', B6: 'partial', B7: 'partial',
      C1: 'partial', C2: 'no', C3: 'partial', C4: 'partial', C5: 'yes', C6: 'na'
    },
    gates: { 'B1-G': { total: '4', done: '3', memo: '지사 1개소 12월 실시 예정' } },
    evidence: { A1: true, A6: true, A7: true, B3: true, C5: true },
    memo: { B1: '지사 1개소 위험성평가 미실시, 결과보고 기록 없음' },
    naReason: { B5: '상주 용역 인원에 대한 수급인 평가는 별도 관리 중', C6: '성과지표 연계 미도입' }
  };

  function fillDemo() {
    state = Object.assign(empty(), {
      profile: Object.assign({}, DEMO.profile),
      answers: Object.assign({}, DEMO.answers),
      gates: JSON.parse(JSON.stringify(DEMO.gates)),
      evidence: Object.assign({}, DEMO.evidence),
      memo: Object.assign({}, DEMO.memo),
      naReason: Object.assign({}, DEMO.naReason),
      history: state.history
    });
    persist();
    renderProfile(); renderSections(); updateProgress(); gateMessage(); renderResult();
    const el = document.getElementById('result');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------------- init ---------------- */
  document.addEventListener('DOMContentLoaded', () => {
    if (!$('#dxSections')) return;
    load();
    renderProfile();
    renderSections();
    bind();
    updateProgress();
    gateMessage();
    renderResult();
    renderHistory();
    if (location.search.indexOf('demo=1') >= 0 || document.body.hasAttribute('data-demo')) fillDemo();
  });
})();
