import { Button } from "@/components/ui/button"
import { useFolderAccess } from "@/hooks/use-folder-access"
import { useRuntimeEnvironment } from "@/hooks/use-runtime-environment"
import type { Project } from "@/lib/api"

function reconnectFailureMessage(error: unknown) {
  const code = (error as { code?: string } | null)?.code
  if (code === "different_folder") {
    return "You chose a different folder. Choose the one this project was created from."
  }
  return "Trace could not reconnect the folder. Try again."
}

function LocalFolderAccess({ sourceId }: { sourceId: string }) {
  const { access, reconnect } = useFolderAccess(sourceId)
  const folder = access.data

  // A review also needs the folder to have passed its last check.
  if (!folder || (folder.granted && folder.available)) {
    return null
  }

  return (
    <div className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-card p-4">
      <div>
        <p className="text-sm font-medium text-foreground">
          Trace needs access to this folder again
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          Choose the same folder to review it or apply changes.
        </p>
        {reconnect.isError ? (
          <p
            role="alert"
            className="mt-2 text-sm text-destructive"
          >
            {reconnectFailureMessage(reconnect.error)}
          </p>
        ) : null}
      </div>
      <Button
        type="button"
        variant="outline"
        disabled={reconnect.isPending}
        onClick={() => reconnect.mutate(folder.canonicalPath)}
      >
        Reconnect folder
      </Button>
    </div>
  )
}

export function FolderAccessNotice({ project }: { project: Project }) {
  const { isTauri } = useRuntimeEnvironment()

  if (!isTauri || project.source !== "local" || !project.local_source_id) {
    return null
  }

  return <LocalFolderAccess sourceId={project.local_source_id} />
}
