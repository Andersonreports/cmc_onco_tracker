/** Run numbers are usually already named "RUN…", so "Run RUN1" reads as a stutter. Drop the extra word. */
export const tidyRun = (s) => (typeof s === "string" ? s.replace(/\brun\s+(?=run[-_ ]?\d)/gi, "") : s);
