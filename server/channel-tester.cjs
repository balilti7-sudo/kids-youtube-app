'use strict';
// Separate Render service. No ingestion process, maintenance task or media proxy.
const express = require('express');
const app = express();
app.disable('x-powered-by');
app.use(require('cors')({origin:'https://localhost', methods:['POST'], allowedHeaders:['Content-Type','Authorization']}));
app.use(express.json({limit:'32kb'}));
process.env.YOUTUBE_CHANNEL_ONLY_TESTER='1';
process.env.YOUTUBE_CATALOG_ENABLED='1';
const configured = ['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','YOUTUBE_CATALOG_API_KEY'].every(k=>Boolean(process.env[k]));
app.get('/health', (_,res)=>res.json({service:'channel-tester',configured}));
if (configured) require('./youtube-catalog.cjs').registerYoutubeCatalog(app);
else app.use('/api/youtube', (_,res)=>res.status(503).json({error:'Verification unavailable'}));
app.listen(process.env.PORT || 8080, '0.0.0.0');
