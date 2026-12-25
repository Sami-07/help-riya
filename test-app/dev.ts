import { serve } from "receiver/serve";
import testApp from "./api/index.ts";

const { url } = await serve(testApp.fetch, 4001);
console.log(`The test app is running on ${url}`);
