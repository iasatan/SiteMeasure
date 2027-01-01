#!/usr/bin/env node

import console from 'node:console';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

// Read the project file
const projectPath = new URL('./otthon.sitemeasure.json', import.meta.url);
const rawData = readFileSync(projectPath, 'utf8');
const backup = JSON.parse(rawData);
const project = backup.project;

console.log(`Project Name: ${project.name}`);
console.log(`Project ID: ${project.id}`);
console.log(`Buildings: ${project.buildings.length}`);
console.log(`Floors: ${project.buildings[0].floors.length}`);
console.log(`Rooms: ${project.buildings[0].floors[0].rooms.length}`);

// Print the storage key
const storageKey = `sitemeasure-project:${project.id}`;
console.log(`Storage Key: ${storageKey}`);
console.log(`JSON Size: ${JSON.stringify(project).length} bytes`);
