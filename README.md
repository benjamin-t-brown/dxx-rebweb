This is a fork of [DXX Rebirth](https://github.com/dxx-rebirth/dxx-rebirth), a source port of [Descent 1](https://www.gog.com/en/game/descent) and [Descent 2](https://www.gog.com/en/game/descent_2) that took those old games from DOS to OpenGL and made them work on modern systems.  This project, DXX RebWeb takes that source port to the internet as website.  It makes these games available for modern browsers through compilation to web assembly, and also in the same spirit it provides a place for web-based multiplayer sessions to run seamlessly in the browser via a dedicated server.  It's easier than ever to play Descent 1 or Descent 2 whether alone or with others online.

This project does not ship any game assets.  Use the GoG links above to purchase it if you do not own the original games, or else something similar.

DXX Rebirth is used as the base so as to start from a game that is as similar to the original version as possible.  That said, there are improvements and changes, and a few things about web browsers that make 1 to 1 not quite possible:
- The ESC key is browser reserved and will always exit fullscreen mode when you press it (and show your cursor if it's hidden).  Use the ~/` (tilde/backtick) key as escape to maintain fullscreen instead of pressing ESC.
- The browser supports a theoretical infinite number of resolutions so the game can squash ahd stretch to fit them if in auto resolution mode.
- Browsers don't have access to your disk, so some options like music folders/playlists and pilot settings and maps need to be dealt with elsewhere.
- Browsers use TCP or WebRTC for multiplayer, and can only emulate original UDP connections, but there is some smoothing applied to ships and missiles to make it easier on the eyes.

None of these are dealbreakers, but they're good to know when playing the game on the web.

This is an AI-assisted project.
