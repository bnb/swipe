// The index utility process main forks at startup: it lists and watches folders; see indexer.ts.
import { answerer, type IndexRequest } from './indexer.ts';

const answer = answerer((reply) => process.parentPort.postMessage(reply));
process.parentPort.on('message', ({ data }: { data: IndexRequest }) => void answer(data));
