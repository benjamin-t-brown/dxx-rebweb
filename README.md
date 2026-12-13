<p align="center"><img src="gateway/web/play/assets/dxx-web.png" width="96" alt="DXX-RebWeb logo"></p>

This is a fork of [DXX Rebirth](https://github.com/dxx-rebirth/dxx-rebirth), a source port of [Descent 1](https://www.gog.com/en/game/descent) and [Descent 2](https://www.gog.com/en/game/descent_2) that took those old games from DOS to OpenGL and made them work on modern systems.  DXX RebWeb takes that source port to the internet as website.  It makes these games available for modern browsers through compilation to web assembly, and in the same spirit, it provides a place for web-based multiplayer sessions to run seamlessly in the browser via a dedicated server.  It's easier than ever to play Descent 1 or Descent 2 whether alone or with others online!

<p align="center">Play at <a href="https://dxx.revirtualis.com"><b>dxx.revirtualis.com</b></a> - Hosted as part of the <a href="https://revirtualis.net">Revirtualis Network</a></p>

## Screenshots

<p align="center"><img src="docs/screenshots/in-game-d2.png" width="820" alt="Descent 2 running in a browser tab at dxx.revirtualis.com: the cockpit view in the first level"></p>

<p align="center">
  <img src="docs/screenshots/server-browser.png" width="49%" alt="Server browser with four games: one running with its scoreboard and map preview open, one in the lobby, one in post-game, and a password-protected one">
  <img src="docs/screenshots/create-game.png" width="49%" alt="Create Game window with mode, player limit, kill goal, mission choice, a powerup list and a 3D map preview of Athena">
</p>
<p align="center">
  <img src="docs/screenshots/mobile-portrait.png" width="300" alt="Phone in portrait: the game on top with the full-width status bar and touch controls below">
</p>

From the top: Descent 2 in a browser tab; the server browser with games in different states, and creating a game with a map preview; phone play in portrait with touch controls.

This project does not ship any game assets.  Use the GoG links above to purchase it if you do not own the original games, or else something similar.

DXX Rebirth is used as the base so as to start from a game that is as similar to the original version as possible.  That said, there are improvements and changes, and a few things about web browsers that make 1 to 1 not quite possible:
- The ESC key is browser reserved and will always exit fullscreen mode when you press it (and show your cursor if it's hidden).  Use the ~/` (tilde/backtick) key as escape to maintain fullscreen instead of pressing ESC.
- The browser supports a theoretical infinite number of resolutions so the game can squash ahd stretch to fit them if in auto resolution mode.
- Browsers don't have access to your disk, so some options like music folders/playlists and pilot settings and maps need to be dealt with elsewhere.
- Browsers use TCP or WebRTC for multiplayer, and can only emulate original UDP connections, but there is some smoothing applied to ships and missiles to make it easier on the eyes.

None of these are dealbreakers, but they're good to know when playing the game on the web.

This is an AI-assisted project.
