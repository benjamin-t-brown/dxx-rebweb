(() => {
 'use strict';

 async function startPlaytest() {
  // SDL2 registers its keyboard listeners on #canvas.
  const canvas = document.getElementById('canvas');
  const status = document.getElementById('playtest-status');
  const hint = document.getElementById('capture-hint');
  const controller = new AbortController();
  window.addEventListener('pagehide', () => controller.abort(), {once: true});
  const showStatus = text => {
   status.textContent = text;
   status.hidden = !text;
  };
  const focusCanvas = () => {
   canvas.focus({preventScroll: true});
  };
  window.addEventListener('focus', focusCanvas, {signal: controller.signal});
  for (const type of ['pointerdown', 'mousedown', 'click'])
   canvas.addEventListener(type, focusCanvas, {signal: controller.signal});
  focusCanvas();
  let finished = false;
  let started = false;
  let gameplay = false;
  let captureWanted = false;
  let pointerLocked = false;
  const updateHint = () => {
   hint.hidden = finished || !gameplay || !captureWanted || pointerLocked;
  };
  let startupTimeout;
  const finish = text => {
   if (finished || controller.signal.aborted)
    return;
   finished = true;
   clearTimeout(startupTimeout);
   controller.abort();
   canvas.hidden = true;
   updateHint();
   showStatus(text);
  };
  const fail = error => finish((started ? 'Playtest stopped. ' : 'Playtest could not start. ') +
   (error?.message || String(error)));
  const getJSON = async (path, missingMessage) => {
   const response = await fetch(path, {signal: controller.signal});
   if (!response.ok)
    throw new Error(response.status === 404 && missingMessage ? missingMessage : (await response.text()).trim());
   return response.json();
  };
  try {
   const id = new URLSearchParams(location.search).get('id');
   if (!id)
    throw new Error('Launch a playtest from the editor.');
   startupTimeout = setTimeout(() => fail('The engine did not enter the mine. Check that both WASM engines are current.'), 30000);
   const bundle = await getJSON('/api/playtest/staged/' + encodeURIComponent(id),
    'This staged mine has expired. Launch it again from the editor.');
   const {game} = bundle;
   const hog = Uint8Array.fromBase64(bundle.hog);
   showStatus('Loading ' + game.toUpperCase() + ' playtest…');
   const {script, data} = await getJSON('/api/playtest/' + game);
   const files = await Promise.all(Object.entries(data).map(async ([name, url]) => {
    const response = await fetch(url, {signal: controller.signal});
    if (!response.ok)
     throw new Error('Could not load ' + name + '.');
    return [name, new Uint8Array(await response.arrayBuffer())];
   }));
   showStatus('Starting solo anarchy…');
   const settings = window.DxxSettings.defaults(game);
   settings.graphics.cockpit = 2;
   settings.audio.musicVolume = 0;
   settings.audio.musicType = 0;
   const dxxSettings = window.DxxSettings.toEngine(settings, game);
   window.Module = {
    canvas,
    keyboardListeningElement: canvas,
    onRuntimeInitialized: focusCanvas,
    dxxGame: game,
    dxxSettings,
    dxxWebSettings: dxxSettings,
    dxxEditorPlaytest: true,
    dxxAllowUnload: true,
    dxxPersistentDirs: [],
    dxxSnapshotDirs: [],
    dxxViewportElement: document.body,
    dxxOnFocusChange: wanted => {
     captureWanted = wanted;
     updateHint();
    },
    dxxOnPointerLockChange: locked => {
     pointerLocked = locked;
     updateHint();
    },
    arguments: ['-hogdir', '/data', '-add-missions-dir', '/missions', '-notitles', '-nomovies', '-nomusic', '-pilot', 'Playtest'],
    preRun: [() => {
     const fs = window.Module.FS;
     fs.mkdirTree('/home/web');
     fs.mkdirTree('/data');
     fs.mkdirTree('/missions');
     for (const [name, content] of files)
      fs.writeFile('/data/' + name, content, {canOwn: true});
     fs.writeFile('/missions/' + bundle.hogName, hog, {canOwn: true});
     fs.writeFile('/missions/' + bundle.descriptorName, new TextEncoder().encode(bundle.descriptor), {canOwn: true});
    }],
    onAbort: fail,
    dxxOnDataError: fail,
    onExit: code => {
     if (code || !started)
      fail(code ? 'Engine exited with status ' + code + '.' : 'The engine exited before loading the mine.');
     else
      finish('Playtest ended. You can close this tab and return to the editor.');
    },
   };
   Object.defineProperty(window.Module, 'dxxGameplayActive', {
    enumerable: true,
    get: () => gameplay,
    set: value => {
     const wasActive = gameplay;
     gameplay = !!value;
     if (gameplay && !wasActive)
      focusCanvas();
     if (gameplay && !started) {
      started = true;
      clearTimeout(startupTimeout);
      showStatus('');
     }
     updateHint();
    },
   });
   const engine = document.createElement('script');
   engine.src = script;
   engine.onerror = () => fail('Could not load the WASM engine.');
   window.addEventListener('error', event => fail(event.error || event.message), {signal: controller.signal});
   window.addEventListener('unhandledrejection', event => fail(event.reason), {signal: controller.signal});
   document.body.append(engine);
  } catch (error) {
   fail(error);
  }
 }
 startPlaytest();
})();
