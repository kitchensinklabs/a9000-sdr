/** WebGL2 visualization layer: one context, a grid of views fed by tap frames. */

export { MAX_COLUMNS, MAX_SPAN, VIEW_COMMAND_DOC, Workspace } from './workspace';
export type {
  TapSource,
  ViewApplyResult,
  ViewCommand,
  ViewSpec,
  ViewStatus,
  ViewTypeDescription,
  WorkspaceDescription,
  WorkspaceStatus,
} from './workspace';

export { ContextLostError, Device, Program } from './device';
export type { DeviceOptions, GLStats } from './device';

export { View } from './views/view';
export type { ViewClass, ViewTypeSpec } from './views/view';
export { LineView } from './views/line';
export { WaterfallView } from './views/waterfall';
export { ScatterView } from './views/scatter';
export { VIEW_TYPES } from './views/registry';

export { COLORMAPS, colormapCss, colormapLUT } from './colormap';
export type { ColormapName } from './colormap';

export { MARGIN, THEME } from './overlay';
export type { Marker, OverlayFrame, Rect } from './overlay';
