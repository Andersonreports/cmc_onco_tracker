import { createContext } from "react";

/** Lets any screen jump to the "Build Excel" tab with one run's builder already open.
 * Provided by App; the default does nothing so components still render on their own. */
export const BuildNavContext = createContext(() => {});
