import { prisma } from "@/lib/db"

// Ranks only change when points change, but /api/auth/me used to rebuild the
// whole leaderboard on every call (including every tab-focus revalidation).
// Throttle + single-flight it: concurrent callers share one in-flight rebuild
// instead of racing each other with N full-table write transactions.
const MIN_REFRESH_INTERVAL_MS = 60_000

let lastRefreshAt = 0
let lastRank = 0
let inFlight: Promise<number> | null = null

async function rebuildRanks(): Promise<number> {
  const users = await prisma.user.findMany({
    select: { id: true, vaultPoints: true },
    orderBy: [{ vaultPoints: "desc" }, { createdAt: "asc" }, { id: "asc" }],
  })

  let previousPoints: number | null = null
  let currentRank = 0

  await prisma.$transaction(
    users.map((user, index) => {
      if (user.vaultPoints !== previousPoints) {
        currentRank = index + 1
        previousPoints = user.vaultPoints
      }

      return prisma.user.update({
        where: { id: user.id },
        data: { rank: currentRank },
      })
    }),
  )

  return currentRank
}

/** Rebuilds dense competition ranks from the current points leaderboard. */
export async function refreshUserRanks(options: { force?: boolean } = {}): Promise<number> {
  const now = Date.now()
  if (!options.force && lastRefreshAt > 0 && now - lastRefreshAt < MIN_REFRESH_INTERVAL_MS) {
    return lastRank
  }

  if (inFlight) return inFlight

  inFlight = (async () => {
    try {
      const rank = await rebuildRanks()
      lastRank = rank
      lastRefreshAt = Date.now()
      return rank
    } finally {
      inFlight = null
    }
  })()

  return inFlight
}
