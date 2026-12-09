import {stripPdf} from "./pdf-metadata.mjs";

self.onmessage = async ({data: file}) => {
  try {
    const result = await stripPdf(file);
    self.postMessage(result, [result.bytes.buffer]);
  } catch (error) {
    self.postMessage({error: error instanceof Error ? error.message : "The PDF could not be cleaned."});
  }
};
