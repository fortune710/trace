import { projectsApi, type ProjectPage } from "@/lib/api"
import { currentCacheEpoch, queueCacheWrite } from "@/lib/cache-epoch"
import {
  mergeApiProjectCache,
  type ApiProjectSync,
  type ApiProjectSyncResult,
  type LocalProjectStore,
} from "@/lib/desktop-projects"

const SYNC_PAGE_SIZE = 100

export type FetchProjectPage = (input: { page: number; pageSize: number }) => Promise<ProjectPage>

export class DesktopApiProjectSynchronizer implements ApiProjectSync {
  private readonly store: LocalProjectStore
  private readonly fetchPage: FetchProjectPage
  private readonly mayStore: (accountId: string) => boolean

  constructor(
    store: LocalProjectStore,
    fetchPage: FetchProjectPage = projectsApi.list,
    mayStore: (accountId: string) => boolean = () => true,
  ) {
    this.store = store
    this.fetchPage = fetchPage
    this.mayStore = mayStore
  }

  async sync(accountId: string): Promise<ApiProjectSyncResult> {
    const fetchedAt = new Date().toISOString()
    const epoch = currentCacheEpoch()
    // A sign-out or another account's sign-in must not be undone by this,
    // whether it began before this sync or during it.
    const isWiped = () =>
      epoch !== currentCacheEpoch() || !this.mayStore(accountId)
    const discarded: ApiProjectSyncResult = {
      projects: [],
      fetchedAt,
      status: "unavailable",
    }

    if (isWiped()) return discarded

    try {
      const apiProjects = await this.fetchAllPages()
      const existing = await this.store.list(accountId)
      if (isWiped()) return discarded

      const merged = mergeApiProjectCache(existing, apiProjects, accountId, fetchedAt)
      // A wipe queued ahead of this write means it must not happen, and one
      // queued behind it removes what it wrote.
      await queueCacheWrite(async () => {
        if (isWiped()) return
        await this.store.replaceApiCache(
          accountId,
          merged.filter((project) => project.persistence === "api_cache"),
          fetchedAt,
        )
      })
      if (isWiped()) return discarded

      return {
        projects: await this.store.list(accountId),
        fetchedAt,
        status: "fresh",
      }
    } catch (error) {
      if (isWiped()) return discarded

      await this.store.markApiCache(accountId, "unavailable", null)

      return {
        projects: await this.store.list(accountId),
        fetchedAt,
        status: "unavailable",
        error,
      }
    }
  }

  private async fetchAllPages() {
    const projects = [] as Awaited<ReturnType<FetchProjectPage>>["items"]
    let page = 1

    while (true) {
      const result = await this.fetchPage({ page, pageSize: SYNC_PAGE_SIZE })
      projects.push(...result.items)
      if (result.next_offset === null) return projects

      page = Math.floor(result.next_offset / SYNC_PAGE_SIZE) + 1
    }
  }
}
