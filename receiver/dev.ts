import receiver from "./server.ts";
import { serve } from "./serve.ts";

const { url } = await serve(receiver.fetch, 4000);
console.log(`The receiver is running on ${url}`);
