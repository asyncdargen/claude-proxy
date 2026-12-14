// Russian dictionaries, one file per area so they can be edited independently.
import shell from './shell';
import accounts from './accounts';
import stats from './stats';
import admin from './admin';
import chat from './chat';
import tokens from './tokens';
import models from './models';

export const RU: Record<string, string> = { ...shell, ...accounts, ...stats, ...admin, ...chat, ...tokens, ...models };
