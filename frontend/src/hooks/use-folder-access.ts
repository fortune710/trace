import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { invoke } from "@tauri-apps/api/core"

import { useSession } from "@/hooks/use-session"
import { getLocalProjectsDatabase } from "@/lib/local-projects-database"

/** Whether the desktop app can read a local project's folder, and how to fix it. */
export function useFolderAccess(sourceId: string) {
  const accountId = useSession().data?.user_id
  const queryClient = useQueryClient()
  const queryKey = ["folder-access", accountId, sourceId]

  const access = useQuery({
    queryKey,
    enabled: Boolean(accountId),
    retry: false,
    queryFn: async () => {
      const database = await getLocalProjectsDatabase()
      const source = await database.resolve(accountId!, sourceId)
      if (!source) return null

      const { canonicalPath } = source
      const granted = await invoke<boolean>("has_local_folder_access", {
        canonicalPath,
      })
      return { canonicalPath, granted }
    },
  })

  const reconnect = useMutation({
    mutationFn: async (canonicalPath: string) => {
      const reconnected = await invoke<boolean>("reconnect_local_folder", {
        canonicalPath,
      })
      if (reconnected) {
        const database = await getLocalProjectsDatabase()
        await database.revalidate(accountId!, sourceId)
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
  })

  return { access, reconnect }
}
