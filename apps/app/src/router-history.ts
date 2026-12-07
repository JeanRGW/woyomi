let inAppNavDepth = 0

export function recordInAppNavigation(): void {
  inAppNavDepth += 1
}

export function hasInAppHistory(): boolean {
  return inAppNavDepth > 0
}

export function consumeInAppHistory(): void {
  if (inAppNavDepth > 0) inAppNavDepth -= 1
}
