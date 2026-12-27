/** Shared by the project hooks and the cache that fills them on launch. */
import type { ProjectPage } from "@/lib/api"
import { toProjectResponse, type DesktopProjectRecord } from "@/lib/desktop-projects"

export const PROJECTS_PAGE_SIZE = 9
export const desktopProjectsQueryKey = ["projects", "desktop"] as const

export function desktopProjectListKey(accountId: string | undefined, page: number) {
  return [...desktopProjectsQueryKey, accountId, page, PROJECTS_PAGE_SIZE] as const
}

export function desktopProjectDetailKey(
  accountId: string | undefined,
  projectId: string | undefined,
) {
  return [...desktopProjectsQueryKey, "detail", accountId, projectId] as const
}

export function desktopProjectPage(
  records: DesktopProjectRecord[],
  page: number,
): ProjectPage {
  const start = (page - 1) * PROJECTS_PAGE_SIZE
  const nextStart = start + PROJECTS_PAGE_SIZE
  return {
    items: records.slice(start, nextStart).map(toProjectResponse),
    next_offset: nextStart < records.length ? nextStart : null,
  }
}
