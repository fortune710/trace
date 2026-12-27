import { createContext } from "react"

import type { DesktopCache } from "@/lib/query-cache"

/** Null on the web, which keeps nothing on disk. */
export const DesktopCacheContext = createContext<DesktopCache | null>(null)
