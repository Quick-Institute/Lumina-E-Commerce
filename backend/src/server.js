import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import connectDB from './config/db.js';
import routes from './routes/routes.js';

const app = express();

// Set TRUST_PROXY=1 when the API runs behind one reverse proxy, so rate limits use the visitor's address
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));

// Only the frontend named in CLIENT_URL may call the API from a browser
app.use(cors({
    origin: (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, ''),
    credentials: true
}));

app.use(express.json());

app.use('/api', routes);

app.use((e, req, res, next) => {
    console.error(e);

    const invalidInput = ['ValidationError', 'CastError'].includes(e.name);

    res.status(e.status || (invalidInput ? 400 : 500)).json({
        message: e.message || 'Server error'
    });
});

const port = process.env.PORT || 5000;

if (process.env.NODE_ENV !== 'test') {
    connectDB()
        .then(() => {
            app.listen(port, () => {
                console.log(`Lumina API running on ${port}`);
            });
        })
        .catch(console.error);
}

export default app;