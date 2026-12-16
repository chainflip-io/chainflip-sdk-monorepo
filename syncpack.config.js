module.exports = {
  indent: '  ',
  semverGroups: [],
  versionGroups: [
    {
      dependencies: ['**'],
      dependencyTypes: ['dev', 'prod', 'resolutions', 'overrides'],
      packages: ['**'],
    },
  ],
};
