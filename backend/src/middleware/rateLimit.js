import {rateLimit} from 'express-rate-limit';

const options = {
    windowMs: 15 * 60 * 1000,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {message: 'Too many requests. Please try again in a few minutes.'}
};

// Applies to every API request
export const apiLimiter = rateLimit({...options, limit: 1000});
// Counts failed sign-ins only
export const loginLimiter = rateLimit({...options, limit: 10, skipSuccessfulRequests: true});
// Registration, password and email actions
export const accountLimiter = rateLimit({...options, limit: 20});
