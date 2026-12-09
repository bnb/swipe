// The index utility process main forks at startup; see indexer.ts.
import { answerer, type ListRequest } from './indexer.ts';

const answer = answerer((reply) => process.parentPort.postMessage(reply));
process.parentPort.on('message', ({ data }: { data: ListRequest }) => void answer(data));
