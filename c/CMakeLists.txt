cmake_minimum_required(VERSION 3.16)
project(jnsl_search VERSION 2.2.0 LANGUAGES C)

# The tests are built when this is the project being built, not when another one (cpp/) includes it.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  set(JNSL_SEARCH_IS_TOP_LEVEL ON)
else()
  set(JNSL_SEARCH_IS_TOP_LEVEL OFF)
endif()
option(JNSL_SEARCH_BUILD_TESTS "Build the runner of the shared suite and the tests of the C API" ${JNSL_SEARCH_IS_TOP_LEVEL})

# Standard C without compiler extensions and with every warning. The code is C99; MSVC has no C99 mode, and in its
# default mode it calls C99 itself an extension, so the standard asked for is C11.
function(jnsl_search_c_settings target)
  set_target_properties(${target} PROPERTIES C_STANDARD 11 C_STANDARD_REQUIRED ON C_EXTENSIONS OFF)
  if(MSVC)
    target_compile_options(${target} PRIVATE /W4)
    target_compile_definitions(${target} PRIVATE _CRT_SECURE_NO_WARNINGS)
  else()
    target_compile_options(${target} PRIVATE -Wall -Wextra -pedantic)
  endif()
endfunction()

add_library(jnsl_search STATIC src/search.c)
target_include_directories(jnsl_search PUBLIC include)
jnsl_search_c_settings(jnsl_search)
# A similarity must be the same bits in every language: no fused multiply-add (spec/search.md, section 8).
if(MSVC)
  target_compile_options(jnsl_search PRIVATE /fp:precise)
else()
  target_compile_options(jnsl_search PRIVATE -ffp-contract=off)
endif()

if(JNSL_SEARCH_BUILD_TESTS)
  enable_testing()

  add_executable(jnsl_search_runner tests/runner.c)
  target_link_libraries(jnsl_search_runner PRIVATE jnsl_search)
  jnsl_search_c_settings(jnsl_search_runner)

  add_executable(jnsl_search_api_test tests/api_test.c)
  target_link_libraries(jnsl_search_api_test PRIVATE jnsl_search)
  jnsl_search_c_settings(jnsl_search_api_test)
  add_test(NAME api COMMAND jnsl_search_api_test)

  # Includes src/search.c itself, with an allocator that runs out of memory.
  add_executable(jnsl_search_allocation_test tests/allocation_test.c)
  target_include_directories(jnsl_search_allocation_test PRIVATE include)
  jnsl_search_c_settings(jnsl_search_allocation_test)
  add_test(NAME allocation COMMAND jnsl_search_allocation_test)

  find_program(JNSL_NODE node)
  if(JNSL_NODE)
    add_test(NAME shared_suite COMMAND ${CMAKE_COMMAND}
      -DRUNNER=$<TARGET_FILE:jnsl_search_runner>
      -DNODE=${JNSL_NODE}
      -DSUITE=${CMAKE_CURRENT_SOURCE_DIR}/../tests
      -DANSWERS=${CMAKE_CURRENT_BINARY_DIR}/answers.txt
      -P ${CMAKE_CURRENT_SOURCE_DIR}/tests/shared_suite.cmake)
  else()
    message(STATUS "node not found: the shared suite is not a test of this build (see tests/README.md)")
  endif()
endif()
