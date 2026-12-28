export type PipBox = {left: number; top: number; width: number}
export const pipRatio = 16 / 9
export const floatingPanelHeight = 52
const minWidth = 192
const maxWidth = 480

export function validPipBox(value: unknown): value is PipBox {
  if (!value || typeof value !== 'object') return false
  const {left, top, width} = value as PipBox
  return Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(width) &&
    Math.abs(left) < 1_000_000 && Math.abs(top) < 1_000_000 && width >= minWidth && width <= maxWidth
}

export function fitPip(box: PipBox, area: {x: number; y: number; width: number; height: number}, margin: number,
                       panelHeight = 0) {
  const width = Math.min(maxWidth, Math.max(minWidth, box.width),
    area.width - 2 * margin, (area.height - 2 * margin - panelHeight) * pipRatio)
  return {
    width,
    left: Math.max(area.x + margin, Math.min(box.left, area.x + area.width - width - margin)),
    top: Math.max(area.y + margin, Math.min(box.top, area.y + area.height - width / pipRatio - panelHeight - margin)),
  }
}

export function resizePip(box: PipBox, delta?: number) {
  const width = delta === undefined ? (box.width >= maxWidth ? minWidth : Math.min(maxWidth, box.width + 48))
    : Math.max(minWidth, Math.min(maxWidth, box.width + delta))
  return {width, left: box.left + box.width - width, top: box.top + (box.width - width) / pipRatio}
}
