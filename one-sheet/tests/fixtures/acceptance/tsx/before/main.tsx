import { Helper } from './helper';

export const run = (callback: () => void) => {
    callback();
    return <Helper value={1} />;
};
