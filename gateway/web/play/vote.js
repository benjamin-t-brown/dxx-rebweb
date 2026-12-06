/*
 * Map vote overlay and server notice toasts.  Module.dxxOnVoteState(state)
 * receives {phase, seconds, my_vote, options:[{slug,title,level,votes}]} from
 * the engine (phase: -1 closed, 0 idle, 1 voting, 2 passed, 3 failed) and
 * Module.dxxOnServerNotice(severity, text) receives notices.  Clicking a card
 * (or pressing 1..8) calls cast(index), which the shell wires to the exported
 * dxx_web_vote_cast and so to upid::vote_cast.
 */
(function (root) {
	'use strict';

	const PHASE_VOTING = 1;

	function percent(option, total) {
		return total > 0 ? Math.round(100 * option.votes / total) : 0;
	}

	// doc: document (or a mock); el: container element; cast(index).
	function createVoteOverlay(doc, el, cast, now) {
		const clock = now || Date.now;
		let state = null;
		let deadline = 0;
		let timerId = 0;

		function render() {
			el.textContent = '';
			if (!state || state.phase < 0 || !state.options.length) {
				el.hidden = true;
				return;
			}
			el.hidden = false;
			const total = state.options.reduce(function (n, o) { return n + o.votes; }, 0);
			const voting = state.phase === PHASE_VOTING;
			const head = doc.createElement('div');
			head.className = 'vote-head';
			const left = Math.max(0, Math.ceil((deadline - clock()) / 1000));
			head.textContent = voting ? 'VOTE FOR NEXT MAP - ' + left + 's'
				: state.phase === 2 ? 'VOTE PASSED' : state.phase === 3 ? 'VOTE FAILED' : 'MAP VOTE';
			el.appendChild(head);
			state.options.forEach(function (o, i) {
				const card = doc.createElement('button');
				card.className = 'vote-card' + (i === state.my_vote ? ' mine' : '');
				card.disabled = !voting;
				card.dataset.index = String(i);
				const title = doc.createElement('span');
				title.className = 'vote-title';
				title.textContent = (i + 1) + '. ' + o.title + (o.level > 1 ? ' (L' + o.level + ')' : '');
				const bar = doc.createElement('span');
				bar.className = 'vote-bar';
				const fill = doc.createElement('span');
				fill.className = 'vote-fill';
				fill.style.width = percent(o, total) + '%';
				bar.appendChild(fill);
				const count = doc.createElement('span');
				count.className = 'vote-count';
				count.textContent = String(o.votes);
				card.append(title, bar, count);
				card.addEventListener('click', function (e) {
					e.stopPropagation();
					choose(i);
				});
				el.appendChild(card);
			});
		}

		function choose(i) {
			if (!state || state.phase !== PHASE_VOTING || i < 0 || i >= state.options.length)
				return false;
			state.my_vote = i; // optimistic; the host's next state confirms
			cast(i);
			render();
			return true;
		}

		return {
			update: function (s) {
				state = s;
				deadline = clock() + (s.seconds || 0) * 1000;
				if (timerId)
					clearInterval(timerId);
				timerId = 0;
				if (s.phase === PHASE_VOTING && typeof setInterval === 'function')
					timerId = setInterval(function () { if (state && state.phase === PHASE_VOTING) render(); }, 250);
				render();
			},
			choose: choose,
			// Digit keys 1..8 vote; returns true if the key was consumed.
			key: function (k) {
				if (!state || state.phase !== PHASE_VOTING || !/^[1-8]$/.test(k))
					return false;
				return choose(Number(k) - 1);
			},
			active: function () { return !!state && state.phase === PHASE_VOTING; },
			stop: function () { if (timerId) clearInterval(timerId); timerId = 0; },
		};
	}

	// Toasts; severity 0 info, 1 warning, 2 error (udp_packet::notice_severity).
	function createToaster(doc, el, setTimer) {
		const timer = setTimer || setTimeout;
		return function toast(severity, text) {
			const t = doc.createElement('div');
			t.className = 'toast sev' + severity;
			t.textContent = text;
			el.appendChild(t);
			while (el.children.length > 4)
				el.removeChild(el.children[0]);
			timer(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 6000);
			return t;
		};
	}

	const api = {createVoteOverlay: createVoteOverlay, createToaster: createToaster, percent: percent};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxVote = api;
}(typeof window !== 'undefined' ? window : globalThis));
