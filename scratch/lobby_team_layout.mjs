// Use the real lobby renderer without loading retail data or opening a network socket.
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

export function serveLobbyShell(file, response) {
	response.end(fs.readFileSync(file, 'utf8').replace('window.DxxShell = {', 'window.DxxShell = {showLobbyWindow, '));
}

export const TEAM_LOBBY = `(() => {
	const players = Array.from({length: 8}, (_, i) => ({
		slot: i + 1, name: i === 0 ? 'Pilot1' : 'Pilot' + (i + 1),
		host: i === 0, team: i % 2 ? 'red' : 'blue'
	}));
	const room = {id: 'team-layout', name: 'Team Practice', ws_url: '/ws/lobby/team-layout'};
	localStorage.setItem('dxx.callsign', 'Pilot1');
	DxxShell.showLobbyWindow(room, '', 'layout-host');
	const {ws} = DxxShell.lobby();
	ws.onmessage({data: JSON.stringify({type: 'state', state: 'lobby', game: 'd2x', mode: 'team_anarchy',
		name: room.name, host: 'Pilot1', level: 1, kill_goal: 20, max_players: 8, players, autoBalance: true})});
	ws.onmessage({data: JSON.stringify({type: 'chat_history', messages: Array.from({length: 40}, (_, i) => ({
		from: players[i % 8].name, text: 'Line ' + (i + 1) + ' of the layout test chat', ts: Date.now(), badge: 'Lobby'
	}))})});
})()`;

export const TEAM_LAYOUT = `(() => {
	const box = document.querySelector('.lb-box'), chat = document.querySelector('.lb-chat');
	const panel = document.getElementById('lb-teams');
	const lists = [...panel.querySelectorAll('ul')];
	const headings = [...panel.querySelectorAll('.lb-team h4')];
	const rowButtons = [...panel.querySelectorAll('.lb-team button')];
	const fontSize = (element) => parseFloat(getComputedStyle(element).fontSize);
	const rects = lists.map((list) => list.getBoundingClientRect());
	const sideBySide = rects[0].left < rects[1].left;
	const listFailures = lists.flatMap((list) => {
		const rowHeight = list.firstElementChild?.getBoundingClientRect().height ?? 0;
		const canScroll = getComputedStyle(list).overflowY === 'auto';
		return list.clientHeight >= Math.round(rowHeight) && list.scrollWidth <= list.clientWidth &&
			(list.scrollHeight <= list.clientHeight || canScroll) ? [] :
			[list.id + ' has ' + list.clientWidth + '×' + list.clientHeight + 'px for a ' +
				list.scrollWidth + 'px-wide list with a ' + Math.round(rowHeight) + 'px first row'];
	});
	return {
		counts: headings.map((heading) => heading.textContent),
		players: lists.map((list) => list.children.length),
		headingsFit: headings.every((heading) => {
			const family = getComputedStyle(heading).fontFamily.split(',')[0].trim().replace(/["']/g, '');
			return family === 'DescentSmall' && [...heading.parentElement.querySelectorAll('.lb-team-player')]
				.every((player) => fontSize(heading) >= fontSize(player));
		}),
		textButtons: rowButtons.length === 15 && rowButtons.every((button) => {
			const style = getComputedStyle(button);
			return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' &&
				['borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'].every((side) => style[side] === '0px') &&
				style.minWidth === '0px' && style.minHeight === '0px' && button.offsetHeight > 0 && button.offsetHeight < 36;
		}),
		listFailures,
		sideBySide,
		shouldBeSideBySide: innerWidth <= 800 && panel.parentElement.clientWidth >= 300,
		chatShare: chat.clientHeight / box.clientHeight,
		tapTargets: [...panel.querySelectorAll('#lb-team-controls button, #lb-team-controls label')].every((el) =>
			el.offsetHeight >= 36 && el.offsetWidth >= 36),
		actions: new Set([...box.querySelectorAll('.lb-actions button')].filter((el) => el.offsetParent)
			.map((el) => Math.round(el.getBoundingClientRect().top / 4))).size
	};
})()`;

export function teamLayoutFailures(result) {
	const failures = [];
	if (result.counts.join('/') !== 'BLUE TEAM (4)/RED TEAM (4)' || result.players.join('/') !== '4/4')
		failures.push('expected four pilots in each team');
	if (!result.headingsFit) failures.push('team headings must use DescentSmall at least as large as player names');
	if (!result.textButtons) failures.push('team row buttons must be compact, borderless and transparent');
	failures.push(...result.listFailures);
	if (result.sideBySide !== result.shouldBeSideBySide) failures.push('team list orientation does not fit the roster width');
	if (!result.tapTargets) failures.push('team control smaller than 36px');
	if (result.actions > 2) failures.push('lobby actions use more than two rows');
	return failures;
}

export async function captureTeamLobby(send, device) {
	const {data} = await send('Page.captureScreenshot', {format: 'png'});
	fs.writeFileSync(fileURLToPath(new URL('t02-lobby-' + device + '.png', import.meta.url)), Buffer.from(data, 'base64'));
}
