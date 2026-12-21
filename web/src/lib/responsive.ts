/** Pure breakpoint policy shared by the sidebar drawer and its tests. */
export const DESKTOP_MIN_WIDTH = 1024;

export function isDesktopWidth(width: number): boolean {
  return Number.isFinite(width) && width >= DESKTOP_MIN_WIDTH;
}

export function shouldTrapMobileDialog(mobileOpen: boolean, desktop: boolean): boolean {
  return mobileOpen && !desktop;
}
