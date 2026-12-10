import { helper } from './helper';

export const run = (callback: () => void): number => {
    callback();
    return helper(2);
};
