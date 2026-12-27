import { useState } from "react"

import { AppShell } from "@/components/layout/app-shell"
import { RequestErrorState } from "@/components/errors/request-error-state"
import { useRefreshErrorToast } from "@/components/errors/use-refresh-error-toast"
import { Button } from "@/components/ui/button"
import { CreateProjectDialog } from "@/components/projects/create-project-dialog"
import { ProjectsPageSkeleton } from "@/components/projects/projects-page-skeleton"
import {
  EmptyProjects,
  ProjectList,
  ProjectPagination,
} from "@/components/projects/project-list"
import { useProjects } from "@/hooks/use-projects"
import { useShortcut } from "@/hooks/use-shortcut"

export function ProjectsPage() {
  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const [page, setPage] = useState(1)
  const {
    data,
    projects,
    hasNextPage,
    isError,
    isFetching,
    isLoading,
    error,
    errorUpdateCount,
    refetch,
  } = useProjects(page)
  const failed = isError && !data
  useRefreshErrorToast(
    isError && !failed,
    errorUpdateCount,
    "Couldn't refresh your projects",
    () => void refetch(),
  )
  useShortcut({ key: "n", enabled: !isCreateOpen, onTrigger: () => setIsCreateOpen(true) })

  return (
    <AppShell>
      <section className="mx-auto w-full max-w-6xl px-6 pt-8 pb-28 md:px-10 md:pt-10">
        {failed ? (
          <RequestErrorState
            error={error}
            title="Couldn't load your projects"
            onRetry={() => void refetch()}
          />
        ) : (
          <>
            <div className="flex items-center justify-between gap-4">
              <h1 className="text-xl font-medium tracking-tight">Projects</h1>
              <Button type="button" onClick={() => setIsCreateOpen(true)}>
                <span aria-hidden="true">+</span>
                Create project
              </Button>
            </div>

            <div className="mt-8">
              {isLoading ? (
                <ProjectsPageSkeleton />
              ) : projects.length === 0 ? (
                <EmptyProjects onCreate={() => setIsCreateOpen(true)} />
              ) : (
                <>
                  <ProjectList projects={projects} />
                  <ProjectPagination
                    page={page}
                    hasNextPage={hasNextPage}
                    isFetching={isFetching}
                    onPrevious={() => setPage((currentPage) => currentPage - 1)}
                    onNext={() => setPage((currentPage) => currentPage + 1)}
                  />
                </>
              )}
            </div>
          </>
        )}
      </section>
      <CreateProjectDialog open={isCreateOpen} onOpenChange={setIsCreateOpen} />
    </AppShell>
  )
}
