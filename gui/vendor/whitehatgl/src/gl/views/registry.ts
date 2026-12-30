/** The view types a workspace can create, keyed by `spec.type`. */

import { LineView } from './line';
import { ScatterView } from './scatter';
import type { ViewClass } from './view';
import { WaterfallView } from './waterfall';

export const VIEW_TYPES: ReadonlyMap<string, ViewClass> = new Map<string, ViewClass>([
  [LineView.spec.type, LineView],
  [WaterfallView.spec.type, WaterfallView],
  [ScatterView.spec.type, ScatterView],
]);
