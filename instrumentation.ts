export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.MINING_RENDER_CACHE_DIR &&
      process.env.NEXT_PHASE !== "phase-production-build" && !process.argv.includes("build")) {
    const { restoreMiningCache } = await import("./src/lib/music/mining-jobs");
    await restoreMiningCache();
  }
}
