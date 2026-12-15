// The index utility process main forks at startup: it lists and watches folders, and serves photo
// bytes to the window's decode workers; see indexer.ts.
import type { MessagePortMain } from 'electron';
import { answerer, type IndexRequest } from './indexer.ts';

const answer = answerer((reply) => process.parentPort.postMessage(reply));
process.parentPort.on(
	'message',
	({ data, ports }: { data: IndexRequest; ports: MessagePortMain[] }) => void answer(data, ports)
);
