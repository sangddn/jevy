// Browser entry for the bundled playground. Examples and fixtures are inlined at build time.
import { mount, type Example } from "./app.js";

declare const __JEVY_EXAMPLES__: Example[];

mount(__JEVY_EXAMPLES__);
