import * as z from "zod";

// Zod would compile its checks with new Function, which the page's policy forbids and reports.
z.config({ jitless: true });
