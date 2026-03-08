FROM apify/actor-node-playwright-chrome:20

COPY package.json package-lock.json ./

RUN npm ci --omit=dev \
    && echo "Dependencies installed."

COPY dist/ ./dist/
COPY .actor/ ./.actor/

CMD ["node", "dist/main.js"]
