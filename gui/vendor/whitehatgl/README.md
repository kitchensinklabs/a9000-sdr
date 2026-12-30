# whitehatgl

WebGL2 views for real-time streams, and the workspace that lays them out. It draws what it is given and knows nothing about where the data comes from: [`whitehatrf`](../whitehatrf) feeds it radio signals, but any source of frames will do.

- **One context, many views.** A `Workspace` owns one WebGL2 context on a container element and draws a grid of views into it: `line` (spectra and waveforms, with axes in the stream's own units), `waterfall` (a scrolling spectrogram with a colour map) and `scatter` (IQ constellations).
- **Driven by commands.** The layout is edited the way a pipeline is: `workspace.apply([{ op: 'addView', id, type, channel, ... }])`, validated as a whole, with errors that say how to fix them. `workspace.describe()` lists every view type and parameter; `workspace.status()` says what each view is showing and what the GPU is doing.
- **Fed by tap frames.** A view subscribes to a named channel of a `TapSource`: anything with `onAnyTap(listener)`, which hands the workspace every frame of every tap and returns a function that unsubscribes. Each frame names its channel and carries a `Float32Array` with a `StreamType` saying what it is: sample format, rate, centre frequency, axis. That data model (`src/core`) is part of this package.
- **Markers.** `workspace.setMarkers([{ lo, hi, label, color, id }])` draws labelled extents on every view with a frequency axis (only `lo` and `hi` are needed). Set `workspace.onMarkerClick = (marker, viewId) => ...` to make them something to pick: the marker comes back with the caller's own `id`, and the pointer shows a hand over them.

```ts
import { Workspace } from 'whitehatgl';

const workspace = new Workspace(document.getElementById('plots')!, source); // source: { onAnyTap(listener) }
workspace.apply([
  { op: 'setLayout', columns: 2 },
  { op: 'addView', id: 'spectrum', type: 'line', channel: 'wide', title: 'Spectrum' },
  { op: 'addView', id: 'fall', type: 'waterfall', channel: 'wide', title: 'Waterfall' },
]);
workspace.start();
```

## Views and their parameters

| View | Shows | Parameters, with defaults |
| --- | --- | --- |
| `line` | the newest frame: a spectrum or a block of samples; complex frames as two traces, I and Q | `yAuto` (true), `yMin` (-120), `yMax` (0), `xAuto` (true), `xMin`, `xMax`, `color`, `color2`, `lineWidth` (1.5 px, 0.5 to 8), `label` (`I`), `label2` (`Q`) |
| `waterfall` | every frame as a row, newest at the top, coloured from `min` to `max` | `min` (-110), `max` (-20), `rows` (256, 16 to 2048), `colormap` (`signal`, `inferno` or `gray`), `xAuto`, `xMin`, `xMax` |
| `scatter` | one point per complex element of the newest frame; overlapping points add up | `scale` (1.5), `autoScale` (false), `pointSize` (3 px, 1 to 32), `color`, `alpha` (0.6) |

`xMin` and `xMax` are in the frame's own axis units (Hz for a spectrum), used when `xAuto` is false; `yMin`, `yMax`, `min` and `max` are in the frame's unit (dBFS for a spectrum). `workspace.describe()` gives the full list, with types, defaults, ranges and what each view accepts.

## Drawing and capturing

Rendering is on demand. `start()` runs a `requestAnimationFrame` loop that draws only when something has changed, and `stop()` ends it. `renderOnce()` draws at once without `requestAnimationFrame`, which a hidden tab does not run. `capture(maxWidth?)` draws and returns a PNG data URL of the plots (the GL drawing and each view's labels and axes), scaled down to `maxWidth` pixels wide if that is given; a workspace with no size gives a 1 by 1 image.

## Requirements

WebGL2. Without it the workspace still takes commands and frames, draws nothing, and says so: each view's status carries the reason and `status().contextLost` is true. There is no WebGPU backend yet. The tests run under Node against a small stand-in for the DOM, with no WebGL and a stand-in 2D context for the overlays (commands, frame routing, overlay labels, and a JavaScript copy of the waterfall shader's index arithmetic), so no GPU is needed.

Tests: `npx vitest run workspace` from the repository root.
